import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { createHash, randomUUID } from 'crypto';
import {
  createReadStream,
  existsSync,
  mkdirSync,
  promises as fsp,
  statSync,
} from 'fs';
import { join } from 'path';
import { diskStorage } from 'multer';
import { repairMultipartText } from './filename-encoding';
import {
  FILE_SIZE_LIMIT,
  isBlockDangerousExecutablesEnabled,
  isDangerousUploadExtension,
  resolveUploadDir,
  signUploadUrl,
  uploadAllowedExts,
  uploadAllowedMimes,
  uploadMaxSizeBytes,
  uploadRelativePathOf,
  uploadUrlPath,
  UPLOAD_ERRORS,
  UPLOAD_WORKSPACES_SEGMENT,
  uploadWorkspaceSegment,
} from './uploads.constants';
import { getTenantContext } from '../common/tenant/tenant-context';
import { AuditLogsService } from '../audit-logs/audit-logs.service';

/** multer diskStorage 写入后挂到 file 上的元数据（对齐 multer 磁盘存储字段子集）。 */
export interface StoredFile {
  fieldname: string;
  originalname: string;
  encoding: string;
  mimetype: string;
  /** 字节数。 */
  size: number;
  /** 落盘目录。 */
  destination: string;
  /** 磁盘存储生成的文件名（UUID + 扩展名）。 */
  filename: string;
  /** 完整磁盘路径。 */
  path: string;
}

/** 上传成功响应体（GET /uploads/{filename} 可达，FILE-01/02、UX-10 复用该结构）。 */
export interface UploadedFileMeta {
  /** 可访问的相对 URL（经 web rewrite / 直接命中 server 静态服务）。 */
  url: string;
  /** 原始文件名（含扩展名，用户可感知）。 */
  name: string;
  /** 字节数。 */
  size: number;
  /** 小写扩展名（无扩展名为空串）。 */
  ext: string;
}

/** 上传审计/校验上下文（可选；缺失不影响上传主链路）。 */
export interface UploadStoreContext {
  actorId?: string;
  workspaceId?: string;
}

/**
 * 文件存储服务（平台统一上传基础，FILE-01/02、UX-10 共享）。
 *
 * 职责拆分：
 * - **静态方法**：供任意 `FileInterceptor('file', FileStorageService.buildMulterOptions())`
 *   装饰器在模块编译期复用（diskStorage 存储策略 / 大小限制）；
 *   纯函数可单测，不依赖实例状态。
 * - **实例方法**：`describe(file)` 生成上传响应元数据（DI 注入，供 controller 及
 *   后续上传消费方复用同一声明）。
 *
 * 存储约定（对齐 uploads.constants.ts）：server/uploads/（UPLOAD_DIR 可覆盖）、
 * 文件名 `UUID.<ext>`、**不限扩展名**（任意类型/无扩展名均放行）、20MB 上限。
 */
@Injectable()
export class FileStorageService {
  private readonly logger = new Logger(FileStorageService.name);

  constructor(@Optional() private readonly auditLogs?: AuditLogsService) {}
  /**
   * 构建 multer 磁盘存储策略（controller 装饰器用）：
   * - destination：落盘 resolveUploadDir()（目录缺失时递归创建）
   * - filename：UUID + 扩展名（generateFilename；无扩展名 → 纯 UUID）
   * - limits：20MB（超限走 multer → Nest 413，与 skills 上传同款机制）
   * - 不再挂 fileFilter：任意扩展名 / 无扩展名一律放行，由模型自行决定如何处理
   *   （能否读取属于模型侧能力判断，控制面不预设类型白名单）。
   */
  static buildMulterOptions() {
    return {
      storage: diskStorage({
        destination: (req, _file, cb) => {
          // M2：按请求空间分区（`<根>/workspaces/<ws>/`），空间来自 WorkspaceGuard 写入的 req.tenant。
          const workspaceId = (req as { tenant?: { workspaceId?: string } })
            ?.tenant?.workspaceId;
          const dir = resolveUploadDir(workspaceId);
          if (!existsSync(dir)) {
            mkdirSync(dir, { recursive: true });
          }
          cb(null, dir);
        },
        filename: (_req, file, cb) => {
          cb(null, FileStorageService.generateFilename(file.originalname));
        },
      }),
      limits: { fileSize: FILE_SIZE_LIMIT },
    };
  }

  /** 提取小写扩展名（`报告.PDF` → `pdf`；无点/点结尾 → null）。 */
  static extractExtension(originalname: string): string | null {
    // 带签名/外部查询串的 URL 不能把 `md?exp=...` 当成扩展名。
    const name = originalname.split(/[?#]/, 1)[0];
    const dot = name.lastIndexOf('.');
    if (dot <= 0 || dot === name.length - 1) return null;
    return name.slice(dot + 1).toLowerCase();
  }

  /** 生成磁盘文件名：`<UUID>__<原始名>`（保留原始名，杜绝重名/路径穿越）。
   *
   *  为什么要把原始名嵌进磁盘名（2026-11-06 实测缺陷）：
   *  此前磁盘名只有 `UUID.ext`，而「下载」用的是静态 URL + `download` 属性；
   *  `describeFileRef` 只能从 URL 尾段取名字 ⇒ 前端拿到的 `fileName` 是 UUID ⇒
   *  用户下载下来的文件叫 `f8a2173c-...-c4151f71756b.docx`（截图缺陷）。
   *  原始名在**落盘时**是已知的（上传链路 file.originalname / 产出物归档 fileName），
   *  但此前只用于响应 DTO，没有持久化 ⇒ 事后无从还原。
   *  把清洗后的原始名嵌进文件名后：静态下载、直接开新标签、describeFileRef
   *  三条路径都能拿到人类可读名；老文件（纯 UUID）保持原行为（降级）。
   *
   *  命名规则 `<uuid>__<safe>`：uuid 固定 36 字符 + `__` 分隔，
   *  `describeFileRef` 用锚定正则剥离，绝不会误伤原始名里自带的 `__`。
   *
   *  安全性：原始名只用 basename 且清洗路径分隔符/控制字符/首尾点，
   *  杜绝路径穿越与隐藏文件；长度按**字节**封顶（中文 3 字节/字，避免 ENAMETOOLONG）。 */
  static generateFilename(originalname: string): string {
    const repaired = repairMultipartText(originalname);
    const ext = FileStorageService.extractExtension(repaired);
    const uuid = randomUUID();
    const safeBase = FileStorageService.sanitizeStoredNameBase(repaired);
    if (!safeBase) {
      return ext ? `${uuid}.${ext}` : uuid;
    }
    return `${uuid}__${safeBase}`;
  }

  /**
   * 由磁盘文件名生成 `Content-Disposition` 值（静态下载用）。
   *
   * 只写 `attachment` 不带 filename 时，浏览器只能用 URL 尾段（= UUID）当文件名，
   * 用户下载下来就是一串编号（2026-11-06 缺陷）。这里：
   * - `filename=`：ASCII 兜底（非 ASCII 替换成 `_`，兼容老客户端）；
   * - `filename*=`：RFC 5987 UTF-8 百分号编码（中文/空格/引号都正确）；
   * - 额外转义 `'()`（RFC 5987 的 attr-char 之外，个别浏览器实现有坑）。
   */
  /**
   * 允许**内联渲染**（`Content-Disposition: inline`）的扩展名白名单。
   *
   * 为什么需要：`/uploads/*` 此前对**所有**文件强制 `attachment`（安全补偿：上传不限
   * 扩展名，若把 .html/.svg 当同源文档内联渲染即可执行脚本）。但这条规则同时把 PDF
   * 也变成"下载"，导致文档站的 PDF iframe 永远空白（2026-11-06 用户实测）。
   * PDF 的安全性由浏览器内置阅读器（独立进程 + 无页面脚本权限）承担，加上
   * `X-Content-Type-Options: nosniff`（MIME 不可嗅探）+ 由扩展名决定的固定
   * `application/pdf`，不会退化成 HTML 执行 ⇒ 只有 PDF 进白名单。
   */
  private static readonly INLINE_DISPOSITION_EXTS = new Set(['pdf']);

  /** 该文件是否应当内联渲染（而非强制下载）。 */
  static prefersInlineDisposition(storedName: string): boolean {
    const ext = FileStorageService.extractExtension(
      FileStorageService.displayNameFromStored(storedName),
    );
    return ext !== null && FileStorageService.INLINE_DISPOSITION_EXTS.has(ext);
  }

  static buildDownloadDisposition(
    storedName: string,
    disposition: 'attachment' | 'inline' = 'attachment',
  ): string {
    const display = FileStorageService.displayNameFromStored(storedName);
    const fallback =
      display.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') ||
      'download';
    const encoded = encodeURIComponent(display).replace(
      /['()*]/g,
      (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
    );
    return `${disposition}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
  }

  /** 磁盘文件名里 `<uuid>__` 前缀的剥离正则（36 字符 UUID + 双下划线）。 */
  private static readonly STORED_NAME_PREFIX =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}__/i;

  /** 从磁盘文件名还原人类可读名（无 `<uuid>__` 前缀 → 原样返回，兼容老文件）。 */
  static displayNameFromStored(stored: string): string {
    const stripped = stored.replace(FileStorageService.STORED_NAME_PREFIX, '');
    return stripped.length > 0 ? stripped : stored;
  }

  /**
   * 清洗原始名作为磁盘名后缀：仅保留 basename、去掉路径分隔符/控制字符、
   * 折叠空白、去首尾点，并按 UTF-8 字节数封顶（保扩展名）。
   * 返回空串表示「不值得嵌」（调用方回落纯 UUID 命名）。
   */
  private static sanitizeStoredNameBase(originalname: string): string {
    const base = (originalname.split(/[\\/]/).pop() ?? '')
      // 控制字符 + Windows 保留字符（路径分隔符已按 basename 处理）
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^\.+/, '');
    if (!base) return '';
    const ext = FileStorageService.extractExtension(base);
    const stem = ext ? base.slice(0, base.length - ext.length - 1) : base;
    // 字节封顶：uuid(36) + '__'(2) + stem + '.' + ext 需 < 255 字节，留足余量
    const MAX_STEM_BYTES = 140;
    let kept = '';
    for (const ch of stem) {
      if (Buffer.byteLength(kept + ch, 'utf8') > MAX_STEM_BYTES) break;
      kept += ch;
    }
    kept = kept.trim();
    if (!kept) return '';
    return ext ? `${kept}.${ext}` : kept;
  }

  /** 轻量上传治理校验（不读魔数；按扩展名/MIME/大小/危险扩展名策略）。 */
  static validateStoredFile(
    file: Pick<StoredFile, 'originalname' | 'mimetype' | 'size'>,
  ): void {
    const name = repairMultipartText(file.originalname);
    const ext = FileStorageService.extractExtension(name) ?? '';
    const maxBytes = uploadMaxSizeBytes();
    if (typeof file.size === 'number' && file.size > maxBytes) {
      throw new BadRequestException({
        code: 'UPLOAD_FILE_TOO_LARGE',
        message: `文件大小超过上限 ${Math.floor(maxBytes / 1024 / 1024)}MB`,
      });
    }

    const allowedExts = uploadAllowedExts();
    if (allowedExts && !allowedExts.has(ext.toLowerCase())) {
      throw new BadRequestException({
        code: 'UPLOAD_FILE_TYPE_NOT_ALLOWED',
        message: `文件扩展名 .${ext || '(none)'} 不在允许列表`,
      });
    }

    const allowedMimes = uploadAllowedMimes();
    const mime = (file.mimetype || '').trim().toLowerCase();
    if (allowedMimes && !allowedMimes.has(mime)) {
      throw new BadRequestException({
        code: 'UPLOAD_FILE_TYPE_NOT_ALLOWED',
        message: `文件 MIME 类型 ${mime || '(empty)'} 不在允许列表`,
      });
    }

    if (
      isBlockDangerousExecutablesEnabled() &&
      isDangerousUploadExtension(ext)
    ) {
      throw new BadRequestException({
        code: 'UPLOAD_DANGEROUS_FILE_BLOCKED',
        message: `危险可执行/脚本文件被禁止上传: .${ext}`,
      });
    }
  }

  /** 计算文件 sha256（流式，避免整文件入内存）。 */
  static async hashFileSha256(filePath: string): Promise<string> {
    return await new Promise<string>((resolve, reject) => {
      const hash = createHash('sha256');
      const stream = createReadStream(filePath);
      stream.on('data', (chunk) => hash.update(chunk));
      stream.on('error', reject);
      stream.on('end', () => resolve(hash.digest('hex')));
    });
  }

  /**
   * 上传落盘后的治理收口：校验策略、计算 sha256（审计用）、记录 best-effort 审计。
   * 不改变返回结构（仍返回 UploadedFileMeta）。
   */
  async finalizeStoredFile(
    file: StoredFile,
    context?: UploadStoreContext,
  ): Promise<UploadedFileMeta> {
    try {
      FileStorageService.validateStoredFile(file);
    } catch (err) {
      // 校验失败时尽量清理已落盘文件（避免孤儿文件）
      await fsp.unlink(file.path).catch(() => undefined);
      throw err;
    }

    const workspaceId = context?.workspaceId ?? getTenantContext()?.workspaceId;
    const meta = this.describe(file, workspaceId);
    let sha256: string | undefined;
    try {
      sha256 = await FileStorageService.hashFileSha256(file.path);
    } catch (err) {
      this.logger.warn(
        `上传文件 sha256 计算失败（不阻断）: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    const actorId = context?.actorId?.trim() || undefined;
    void this.auditLogs?.recordBestEffort({
      workspaceId,
      actorType: actorId ? 'user' : 'system',
      actorId: actorId ?? 'system',
      action: 'upload.stored',
      category: 'security',
      severity: 'info',
      target: `upload:${meta.url}`,
      summary: `文件已上传: ${meta.name}`,
      metadata: {
        url: meta.url,
        name: meta.name,
        size: meta.size,
        ext: meta.ext,
        mime: file.mimetype ?? '',
        sha256: sha256 ?? null,
        originalName: repairMultipartText(file.originalname),
        storedFilename: file.filename,
      },
    });

    if (sha256) {
      this.logger.log(
        `upload.stored name=${meta.name} size=${meta.size} sha256=${sha256} url=${meta.url}`,
      );
    }

    return meta;
  }

  /** 上传成功响应元数据：`{url: '/uploads/<filename>', name, size, ext}`。
   *  `name` 经 repairMultipartText 修复 latin1/UTF-8 错位（中文文件名乱码根因），
   *  保证落库/展示/下载文件名与用户选择时一致。 */
  describe(file: StoredFile, workspaceId?: string): UploadedFileMeta {
    const name = repairMultipartText(file.originalname);
    return {
      url: signUploadUrl(uploadUrlPath(file.filename, workspaceId)),
      name,
      size: file.size,
      ext: FileStorageService.extractExtension(name) ?? '',
    };
  }

  /**
   * P2：将产出物文本内容落盘 uploads 目录（worker 完成回流上送的真实文件内容），
   * 返回控制面可访问的 URL——doc/file 产出物归档时用真实文件替换 worker 容器路径
   * 占位（/tmp/opencode/...），前端下载链接不再 404。文件名 UUID.<ext>（扩展名取
   * originalName；无扩展名 → 纯 UUID）。
   */
  static async saveTextFile(
    content: string,
    originalName: string,
  ): Promise<UploadedFileMeta> {
    // 产出物标题可能来自中文内容/worker 路径：与上传链路同口径修复 latin1 错位
    const safeName = repairMultipartText(originalName);
    const workspaceId = getTenantContext()?.workspaceId;
    const dir = resolveUploadDir(workspaceId);
    await fsp.mkdir(dir, { recursive: true });
    const filename = FileStorageService.generateFilename(safeName);
    await fsp.writeFile(join(dir, filename), content, 'utf8');
    return {
      url: signUploadUrl(uploadUrlPath(filename, workspaceId)),
      name: safeName,
      size: Buffer.byteLength(content, 'utf8'),
      ext: FileStorageService.extractExtension(safeName) ?? '',
    };
  }

  /**
   * FR-41：将 worker 工作区拉取的二进制文件内容落盘 uploads 目录（group_post fileRef
   * 归档路径），返回控制面可访问的 URL。与 saveTextFile 对称，区别是 Buffer 直写
   * （二进制安全，不按 utf8 转码）。文件名 UUID.<ext>（扩展名取 originalName）。
   */
  static async saveBufferFile(
    content: Buffer,
    originalName: string,
  ): Promise<UploadedFileMeta> {
    // 与 saveTextFile 同口径：产出物原始名同样可能是 latin1 错位的中文
    const safeName = repairMultipartText(originalName);
    const workspaceId = getTenantContext()?.workspaceId;
    const dir = resolveUploadDir(workspaceId);
    await fsp.mkdir(dir, { recursive: true });
    const filename = FileStorageService.generateFilename(safeName);
    await fsp.writeFile(join(dir, filename), content);
    return {
      url: signUploadUrl(uploadUrlPath(filename, workspaceId)),
      name: safeName,
      size: content.length,
      ext: FileStorageService.extractExtension(safeName) ?? '',
    };
  }

  /**
   * 产出物 fileRef 归一化为可访问 URL（FILE-02）。
   *
   * worker 上报的 fileRef（12 篇 §3.1）与浏览器上传的 /uploads URL 是两条路径：
   * - `/uploads/<name>` → 原样（控制面静态服务 + web rewrite 可达）
   * - `http(s)://...` 完整 URL → 原样（外部引用，前端新标签打开）
   * - 其他（worker 工作区原始路径 / 纯文件名）→ 提取 basename 映射为 `/uploads/<basename>`
   *   （文件已由控制面落盘 uploads 目录时可达；否则前端对 404 降级展示）
   */
  static normalizeFileRef(ref: string): string {
    if (!ref) return ref;
    if (ref.startsWith('/uploads/') || /^https?:\/\//i.test(ref)) {
      return ref;
    }
    const base = ref.split(/[\\/]/).pop() ?? '';
    if (base && FileStorageService.extractExtension(base)) {
      const workspaceId = getTenantContext()?.workspaceId;
      return signUploadUrl(uploadUrlPath(base, workspaceId));
    }
    return ref;
  }

  /**
   * 归档内容读取（read_file 的归档路径）：控制面落盘文件（/uploads/<name>）或**内联正文**。
   * - /uploads/<name>：与 saveBufferFile/saveTextFile 对称的读法；basename 经 split 提取后
   *   与 uploads 根目录拼接，杜绝路径穿越；磁盘缺失 → 抛错（platform-mcp read_file 调用方
   *   统一转 404 业务错误）。
   * - **内联正文**（text 类产出物）：见下方说明。
   *
   * ⚠️ **内联正文例外**（缺陷 1）：`text` 类产出物的 `contentRef` **存的就是正文**
   * （见 ArtifactsService.append：`contentRef = type === 'text' ? content : …`）——
   * 它在**平台产出物库**里，从来没有对应的工作区文件。按老口径把它当「非 /uploads/
   * 引用」抛错 ⇒ agent 读 text 产出物永远是「文件不存在」，而正文明明就在库里。
   * ⇒ 非文件引用形态的 contentRef 按**内联正文**返回字节（判定见 isInlineContentRef）。
   */
  static async readUploadedFile(fileUrl: string): Promise<Buffer> {
    // ⚠️ 顺序要紧：**先判内联正文**，再走文件路径。
    // normalizeFileRef 会把「末段像文件名」的引用一律映射成 /uploads/<basename>
    // （正文里出现 "… 见 issue.update …" 这类片段时同样会被映射），若先归一化，
    // 内联正文会被误当成 uploads 文件去读磁盘 → 又变成「文件不存在」。
    if (FileStorageService.isInlineContentRef(fileUrl)) {
      return Buffer.from(fileUrl, 'utf8');
    }
    const url = FileStorageService.normalizeFileRef(fileUrl);
    const relative = uploadRelativePathOf(url);
    if (relative !== null) {
      // M2：`/uploads/workspaces/<ws>/...` 只允许当前空间读取；
      // 存量 `/uploads/<file>`（无空间段）保持可读（迁移期兼容）。
      const ctxWorkspaceId = getTenantContext()?.workspaceId;
      const prefix = `${UPLOAD_WORKSPACES_SEGMENT}/`;
      if (relative.startsWith(prefix) && ctxWorkspaceId) {
        const seg = relative.slice(prefix.length).split('/')[0];
        if (seg !== uploadWorkspaceSegment(ctxWorkspaceId)) {
          throw new ForbiddenException({
            code: 'UPLOAD_WORKSPACE_MISMATCH',
            message: '无权读取其它工作空间的文件',
          });
        }
      }
      const baseDir = resolveUploadDir();
      const resolved = join(baseDir, relative);
      if (!resolved.startsWith(baseDir)) {
        throw new BadRequestException({
          code: UPLOAD_ERRORS.FILE_NOT_READABLE,
          message: '文件路径非法',
        });
      }
      return fsp.readFile(resolved);
    }
    throw new BadRequestException({
      code: UPLOAD_ERRORS.FILE_NOT_READABLE,
      message: '仅支持读取已归档落盘的 /uploads/ 文件',
    });
  }

  /**
   * contentRef 是「内联正文」还是「文件引用」？
   *
   * 归档表里两种形态并存（**同一列**）：
   * - `doc`/`file` 类：`contentRef` = 文件引用（`/uploads/<uuid>.<ext>`，或内容没抓到时
   *   的 worker 工作区原始路径）；
   * - `text` 类：`contentRef` = 正文本身（多行 markdown / 短句）。
   *
   * 判定（**按引用形态**，因为 read_file 这条链路上拿不到产出物类型——它只转发
   * contentRef）：
   * - 绝对路径（`/…`）、Windows 盘符、URL → **文件引用**；
   * - basename 形如 `name.ext`（含相对路径 `docs/a.md`）→ **文件引用**；
   * - 其余 → **内联正文**。
   *
   * ⚠️ 已知歧义（保守取舍）：doc/file 产出物若内容没抓到、且 fileRef 是个**无扩展名
   * 的裸名**（如 `notes`），会被当成内联正文返回（返回的是那个名字本身）。
   * 取「宁可当成文件引用报 404」会把 text 产出物的**短正文**（如 `已完成`）也判死，
   * 取当前口径最多影响这种极罕见的归档行。
   */
  static isInlineContentRef(ref: string): boolean {
    if (!ref) {
      return false;
    }
    if (ref.startsWith('/') || ref.startsWith('\\')) {
      return false;
    }
    if (/^[A-Za-z]:[\\/]/.test(ref)) {
      return false;
    }
    if (/^(https?|file):\/\//i.test(ref)) {
      return false;
    }
    const base = ref.split(/[\\/]/).pop() ?? '';
    return !/\.[A-Za-z0-9]{1,10}$/.test(base);
  }

  /** 从已归一化的 fileRef 派生展示元数据（文件名 / 扩展名 / 磁盘大小，FILE-02 前端徽章）。 */
  static describeFileRef(fileUrl: string): {
    name: string;
    ext: string;
    size: number | null;
  } {
    const base = fileUrl.split(/[?#]/, 1)[0].split(/[\\/]/).pop() ?? fileUrl;
    let size: number | null = null;
    const relative = uploadRelativePathOf(fileUrl);
    if (relative !== null) {
      try {
        const baseDir = resolveUploadDir();
        const resolved = join(baseDir, relative);
        size = resolved.startsWith(baseDir) ? statSync(resolved).size : null;
      } catch {
        // 磁盘不存在（worker 原始路径未落盘 uploads）→ size 缺省，前端不显示大小徽章
        size = null;
      }
    }
    // 磁盘名是 `<uuid>__<原始名>`：对外还原人类可读名（老文件纯 UUID → 原样）
    const name = FileStorageService.displayNameFromStored(base);
    return {
      name,
      ext: FileStorageService.extractExtension(name) ?? '',
      size,
    };
  }
}
