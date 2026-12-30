import { NestFactory } from '@nestjs/core';
import { Logger, ValidationPipe } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { runWithRequestContext } from './common/request-context/request-context';
import { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Logger as PinoLogger } from 'nestjs-pino';
import * as express from 'express';
import { AppModule } from './app.module';
import {
  setSwaggerRawDocument,
  SwaggerDocsProvider,
} from './swagger-mcp/swagger-docs.provider';
import {
  isUploadSignatureRequired,
  resolveUploadDir,
  verifyUploadUrlSignature,
} from './uploads/uploads.constants';
import { FileStorageService } from './uploads/uploads.service';

async function bootstrap() {
  // bufferLogs：缓冲 Nest 启动期框架日志，useLogger 后 flush 输出为 pino JSON
  // bodyParser: false → 禁用 Nest 默认 100kb 限制，改由下方 express.json({limit:'5mb'}) 接管
  // （Worker 全量 provider 上报可达 5mb，未配置也展示场景）
  // Integrations inbound HMAC 要求 rawBody 原始字节（MAJOR-1 fix）：
  // - Express 场景：rawBody:true 使 Nest 在 bodyParser 阶段保留原始 Buffer 到 req.rawBody；
  // - 本项目 bodyParser:false（自行接管 5mb 限制），故需在 express.json verify 回调显式填充 req.rawBody。
  // - Fastify 场景：若检测到 FastifyAdapter，则改用 fastify contentParser 同步填充 req.rawBody（见下方分支注释）。
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bufferLogs: true,
    bodyParser: false,
    rawBody: true,
  } as never);

  app.enableShutdownHooks();

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    Logger.log(
      `Received ${signal}, starting graceful shutdown...`,
      'Bootstrap',
    );
    try {
      await app.close();
      process.exit(0);
    } catch (err) {
      Logger.error(
        `Graceful shutdown failed: ${
          err instanceof Error ? (err.stack ?? err.message) : String(err)
        }`,
        undefined,
        'Bootstrap',
      );
      process.exit(1);
    }
  };
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));

  // 全局路由前缀 /api/v1（对齐 09 篇 API 契约）
  app.setGlobalPrefix('api/v1');

  // Request ID propagation (x-request-id): generate when missing, echo in response.
  app.use((req: any, res: any, next: any) => {
    const header = req.headers['x-request-id'];
    const id =
      typeof header === 'string' && header.length > 0 ? header : randomUUID();
    req.id = id;
    req.headers['x-request-id'] = id;
    res.setHeader('x-request-id', id);
    runWithRequestContext({ requestId: id }, () => next());
  });

  // 静态文件服务：/uploads/* → server uploads 目录（上传端点磁盘存储目录，读/写同源）。
  // 文件经 UPLOAD_DIR 可覆盖（默认 server/uploads，upload.constants resolveUploadDir 同源）；
  // 目录不存在时静态挂载不报错，首次上传由 multer destination 递归创建。
  //
  // 安全响应头（放宽上传扩展名白名单后的必要补偿，不是安全倒退）：
  // 上传端点已不限扩展名（zip / html / svg / 代码等均可落盘），若浏览器把 .html/.svg
  // 当作本站源的文档内联渲染，即可拿到本源权限执行脚本 ⇒ 故对 /uploads 下所有响应强制：
  // - Content-Disposition: attachment → 顶层导航一律下载，不在本源渲染；
  // - X-Content-Type-Options: nosniff → 禁止浏览器按内容嗅探 MIME；
  // - Content-Security-Policy: default-src 'none'; sandbox → 万一被当文档解析也无外链/脚本。
  // 说明：Content-Disposition 只影响顶层导航，不影响 <img src="/uploads/x.png"> 等子资源
  // 加载（浏览器对子资源忽略该头），图片预览/缩略图展示保持可用。
  // 空间分区上传 URL 签名校验（M3 安全收口）：/uploads/workspaces/* 必须带有效
  // exp/sig，防枚举/UUID 猜测盗链；存量 /uploads/<file> 保持可读（兼容旧数据）。
  // 迁移期可用 UPLOAD_URL_SIGNATURE_ENFORCE=false（或 UPLOAD_REQUIRE_SIGNATURE=false）关闭（默认开启）。
  app.use('/uploads', (req: any, res: any, next: any) => {
    if (!isUploadSignatureRequired()) return next();
    const ok = verifyUploadUrlSignature(
      String(req.originalUrl ?? ''),
      (req.query ?? {}) as { exp?: unknown; sig?: unknown },
    );
    if (ok) return next();
    res.status(403).json({
      code: 'UPLOAD_URL_SIGNATURE_INVALID',
      message: '文件链接无效或已过期，请重新从接口获取',
    });
  });

  app.useStaticAssets(resolveUploadDir(), {
    prefix: '/uploads/',
    setHeaders: (res) => {
      // 下载文件名：磁盘名是 `<uuid>__<原始名>`（见 uploads.service generateFilename）。
      // 只写 `attachment` 不带 filename 时，浏览器只能用 URL 尾段当文件名 ⇒ 用户拿到的是
      // 一串编号（2026-11-06 缺陷）。这里从磁盘名还原原始名并写 RFC 5987 的 filename*。
      const rawPath = (res.req?.url ?? '').split('?')[0] ?? '';
      let stored = '';
      try {
        stored = decodeURIComponent(rawPath.split('/').pop() ?? '');
      } catch {
        stored = rawPath.split('/').pop() ?? '';
      }
      // PDF 需要**内联**才能被文档站的 iframe 渲染（attachment 会让它变下载 ⇒ 空白）；
      // 其余类型仍然强制下载（上传不限扩展名，内联 .html/.svg 等于同源 XSS）。
      const inlinePdf = FileStorageService.prefersInlineDisposition(stored);
      res.setHeader(
        'Content-Disposition',
        FileStorageService.buildDownloadDisposition(
          stored,
          inlinePdf ? 'inline' : 'attachment',
        ),
      );
      res.setHeader('X-Content-Type-Options', 'nosniff');
      // 内联 PDF 不能带 `sandbox` 指令：Chrome 内置阅读器在 sandbox 文档里不渲染。
      res.setHeader(
        'Content-Security-Policy',
        inlinePdf ? "default-src 'none'" : "default-src 'none'; sandbox",
      );
    },
  });

  app.use(
    express.json({
      limit: '5mb',
      verify: (req: any, _res: any, buf: Buffer) => {
        req.rawBody = buf;
      },
    }),
  );
  app.use(
    express.urlencoded({
      limit: '5mb',
      extended: true,
      verify: (req: any, _res: any, buf: Buffer) => {
        req.rawBody = buf;
      },
    }),
  );

  // 全局 DTO 校验（class-validator，对齐 09 篇 §2.1 的 VALIDATION_* 语义）
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: false,
    }),
  );

  // pino JSON 结构化日志：HTTP 访问日志由 nestjs-pino LoggerModule 自动注册中间件，
  // 此处将全局 Nest Logger 接管为 pino，业务日志统一输出 JSON 行
  app.useLogger(app.get(PinoLogger));
  app.flushLogs();

  // OpenAPI (Swagger) 文档，挂载于 /api/v1/docs
  const config = new DocumentBuilder()
    .setTitle('AI Agents Platform API')
    .setDescription('AI 智能体平台控制面 API')
    .setVersion('1.0')
    .addBearerAuth()
    .build();
  const document = SwaggerModule.createDocument(app, config);
  SwaggerModule.setup('api/v1/docs', app, document);

  // Swagger-MCP（vteam-api）数据源：createDocument 结果写入模块级 store 并做一次
  // $ref dereference 缓存（v11 clone 输入，不污染 Swagger UI 文档；失败 warn 降级
  // 原始文档，不阻断启动），供 generateSwaggerTools 生成 MCP 工具
  setSwaggerRawDocument(document);
  await new SwaggerDocsProvider().initialize();

  const port = process.env.PORT ?? 3000;
  await app.listen(port);
  Logger.log(
    `🚀 Server running on http://localhost:${port}/api/v1`,
    'Bootstrap',
  );
}
bootstrap();
