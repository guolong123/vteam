import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { WorkerOrJwtAllowed } from '../auth/decorators/worker-or-jwt.decorator';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public } from '../auth/decorators/public.decorator';
import { WorkerOrJwtGuard } from '../workers/worker-or-jwt.guard';
import { AdminGuard } from '../users/admin.guard';
import { WorkspaceAdminGuard } from '../common/guards/workspace-admin.guard';
import { CreateModelDto } from './dto/create-model.dto';
import { QueryModelsDto } from './dto/query-models.dto';
import { ProbeEndpointDto } from './dto/probe-endpoint.dto';
import { UpdateModelDto } from './dto/update-model.dto';
import { SetModelSelectedDto } from './dto/set-model-selected.dto';
import { UpdateProviderDto } from './dto/update-provider.dto';
import { UpdateProviderOwnerDto } from './dto/update-provider-owner.dto';
import { SetModelCredentialDto } from './dto/set-model-credential.dto';
import { ModelsService } from './models.service';

/**
 * 模型目录管理端点（C3 CRUD + C4 凭据，17 篇 §3.4 安全基线）。
 * 全局 JwtAuthGuard（APP_GUARD）已鉴权：
 * - POST/PATCH/DELETE（写操作）挂 AdminGuard；
 * - GET（成员只读）不挂 AdminGuard——目录/凭据状态只读可见。
 * 全局前缀 /api/v1（main.ts 已设置），实际路由 /api/v1/models。
 */
@ApiTags('models')
@ApiBearerAuth()
@Controller('models')
export class ModelsController {
  constructor(private readonly modelsService: ModelsService) {}

  /**
   * 目录列表（enabled 过滤 + providerID/modelID/name 搜索 + 分页，成员只读）。
   * GET /api/v1/models?enabled=true&providerID=opencode&name=deepseek&page=1&pageSize=20
   *   → 200 {items, total, page, pageSize}
   */
  @Get()
  @ApiOperation({
    summary: '模型目录列表（enabled 过滤 + 搜索 + 分页，成员只读）',
  })
  findAll(@Query() query: QueryModelsDto) {
    return this.modelsService.findAll(query);
  }

  /**
   * Provider 聚合列表（Provider 页数据源，成员只读）。
   * GET /api/v1/models/providers → 200 + Array<{providerID, modelCount, configured, fingerprint, revokedAt}>
   *   providerID 来自 models 表聚合（已有模型归属的 provider）；modelCount = enabled 模型数；
   *   configured = ModelCredential 存在且未 revoked；fingerprint 仅脱敏指纹（无明文）。
   *   声明在 :id 之前——NestJS 路由按声明顺序匹配，静态段必须先于参数段。
   */
  @Get('providers')
  @ApiOperation({ summary: 'Provider 聚合列表（模型数 + 凭据状态，成员只读）' })
  listProviders() {
    return this.modelsService.listProviders();
  }

  /**
   * opencode 集成注册表 = **可配置 provider 全集**（成员只读）。
   * GET /api/v1/models/integrations → 200 {degraded, items:[{id,name,apiKey,inCatalog,credential}]}
   *   数据源 = worker 执行端点 `GET /integrations` → 被驱动端集成注册表（实测 239 项）；
   *   没有模型行的内置集成（opencode-go 等）只有这里能被发现（管理页「找不到 provider」的根因）；
   *   无在线 worker / 取列表失败 → degraded:true + items:[]（列表类端点不阻断页面）；
   *   静态段 integrations 声明在 :id 之前（NestJS 按声明顺序匹配）。
   */
  @Get('integrations')
  @ApiOperation({
    summary: 'opencode 可配置 provider 全集（集成注册表，成员只读）',
  })
  listIntegrations() {
    return this.modelsService.listOpencodeIntegrations();
  }

  /**
   * 按 provider 吊销凭据（软撤销，AdminGuard）。
   * DELETE /api/v1/models/providers/:providerID/credentials → 200 + 脱敏视图
   *   凭据不存在 → 404 MODEL_CREDENTIAL_NOT_FOUND；
   *   不依赖模型行存在（worker-only provider 也能删）；
   *   静态段 providers 声明在 :id 之前（对齐 @Get('providers') 顺序）。
   */
  @Delete('providers/:providerID/credentials')
  @UseGuards(WorkspaceAdminGuard)
  @ApiOperation({
    summary: '按 provider 吊销凭据（不依赖模型 id，AdminGuard）',
  })
  revokeCredentialByProvider(@Param('providerID') providerID: string) {
    return this.modelsService.revokeCredentialByProvider(providerID);
  }

  /**
   * 按 provider 保存凭据（**注册表级** provider 的唯一入口，AdminGuard）。
   * POST /api/v1/models/providers/:providerID/credentials {token, providerID?, targetWorkerIds?}
   *   → 201 + 脱敏视图
   *   不依赖模型行存在——`opencode-go` 这类没有模型行的内置集成也能配 apikey
   *   （落库 → worker 凭据同步写入被驱动端 → 前端延迟 POST /models/sync 带出模型行）；
   *   provider 三查皆无（无模型行 ∧ 无既有凭据 ∧ 不在集成注册表）→ 404 PROVIDER_NOT_FOUND；
   *   body.providerID 与路径不一致 → 400 MODEL_PROVIDER_MISMATCH；
   *   非 local/custom 且 token 空 → 400 MODEL_TOKEN_REQUIRED。
   *   静态段 providers 声明在 :id 之前（对齐 @Get('providers') 顺序）。
   */
  @Post('providers/:providerID/credentials')
  @UseGuards(WorkspaceAdminGuard)
  @ApiOperation({
    summary: '按 provider 保存凭据（不依赖模型 id，AdminGuard）',
  })
  setCredentialByProvider(
    @Param('providerID') providerID: string,
    @Body() dto: SetModelCredentialDto,
  ) {
    return this.modelsService.setCredentialByProvider(
      providerID,
      dto.token,
      dto.providerID,
      dto.targetWorkerIds,
    );
  }

  /**
   * 按 provider 物理删除（整 Provider 重建场景，AdminGuard）。
   * DELETE /api/v1/models/providers/:providerID → 200 + {providerID, deletedModels, deletedCredential}
   *   物理删除该 provider 全部模型行 + WorkerModelAvailability + ModelCredential（若存在）；
   *   provider 全无痕迹（无模型行 ∧ 无凭据 ∧ worker caps 无提及）→ 404 MODEL_NOT_FOUND；
   *   幽灵行（仅 worker caps 提及）可删 deletedModels:0；
   *   删除带 baseUrl 的行 → 触发 C6 门控下发。
   *   静态段 providers 声明在 :id 之前（对齐 @Get('providers') 顺序）。
   */
  @Delete('providers/:providerID')
  @UseGuards(WorkspaceAdminGuard)
  @ApiOperation({
    summary: '按 provider 物理删除（全部模型行 + 凭据 + 可用性，AdminGuard）',
  })
  removeProvider(@Param('providerID') providerID: string) {
    return this.modelsService.removeProvider(providerID);
  }

  /**
   * 探测 OpenAI 兼容端点的模型元数据（C8 自动预填，AdminGuard）。
   * POST /api/v1/models/probe-endpoint {baseUrl} → 200 + {models:[{id, context?}]}
   *   context 来自 vLLM 的 max_model_len（OpenAI 官方端点无此字段 → 空返回）；
   *   探测失败不报错（返回空列表，前端提示手填）——探测是便利功能不是校验。
   *   静态段 probe-endpoint 声明在 :id 之前（Nest 路由按声明顺序匹配）。
   */
  @Post('probe-endpoint')
  @UseGuards(WorkspaceAdminGuard)
  @ApiOperation({
    summary:
      '探测端点模型元数据（vLLM max_model_len → 上下文长度预填，AdminGuard）',
  })
  probeEndpoint(@Body() dto: ProbeEndpointDto) {
    return this.modelsService.probeEndpoint(dto.baseUrl);
  }

  /**
   * 从 models.dev 同步**逐模型**能力（AdminGuard）。
   * POST /api/v1/models/sync-capabilities {providerIDs?: string[], overwrite?: boolean}
   *
   * 为什么需要：模型能力（是否支持图片等）**逐模型不同**（同 provider 内也有差异），
   * 而自动入库路径拿不到能力、上游 `/models` 也不返回。opencode 生态的权威来源是
   * models.dev（opencode 文档明说模型能力取自它）。本端点按模型逐个回填，不做 provider 级拉平。
   *
   * 缺省只补空缺（不动管理员已显式配置的能力）；`overwrite:true` 强制覆盖。
   * 返回 {catalogFetched, providers, matched, updated, skippedCustom, missing}。
   */
  @Post('sync-capabilities')
  @UseGuards(AdminGuard)
  @ApiOperation({
    summary:
      '从 models.dev 同步逐模型能力（modalities/toolCall/limit，AdminGuard）',
  })
  syncCapabilities(
    @Body()
    dto: {
      providerIDs?: string[];
      overwrite?: boolean;
    },
  ) {
    return this.modelsService.syncCapabilitiesFromModelsDev({
      providerIDs: dto?.providerIDs,
      overwrite: dto?.overwrite === true,
    });
  }

  /**
   * Provider 级配置更新（AdminGuard）：一次原子重写该 provider 全部模型行的
   * providerType + baseUrl。
   * PATCH /api/v1/models/providers/:providerID {providerType?, baseUrl?} → 200 + ProviderSummary
   *   baseUrl=null/空串 = 清空（cloud 可去掉自定义端点）；local/custom 需 http(s) URL；
   *   两字段皆缺 → 400；provider 无模型行 → 404 MODEL_NOT_FOUND；
   *   有活跃凭据时触发 C6 全量下发（worker 重写 opencode.json）。
   *   静态段 providers 声明在 :id 之前（Nest 路由按声明顺序匹配）。
   */
  @Patch('providers/:providerID/owner')
  @UseGuards(WorkspaceAdminGuard)
  @ApiOperation({
    summary: '修改 Provider 所有者（platform=全员可见；user=仅指定成员可见）',
  })
  updateProviderOwner(
    @Param('providerID') providerID: string,
    @Body() dto: UpdateProviderOwnerDto,
  ) {
    return this.modelsService.updateProviderOwner(providerID, dto);
  }

  @Patch('providers/:providerID')
  @UseGuards(WorkspaceAdminGuard)
  @ApiOperation({
    summary:
      '更新 Provider 配置（providerType/baseUrl 全模型行原子重写，AdminGuard）',
  })
  updateProvider(
    @Param('providerID') providerID: string,
    @Body() dto: UpdateProviderDto,
  ) {
    return this.modelsService.updateProvider(providerID, dto);
  }

  /**
   * 实时同步 opencode 模型（live 拉取 + 孤儿禁用，AdminGuard）。
   * POST /api/v1/models/sync → 200 {synced, disabled, liveModels}
   * 声明在 :id 之前——静态段先于参数段。
   */
  @Post('sync')
  @UseGuards(WorkspaceAdminGuard)
  @ApiOperation({
    summary: '实时同步 opencode 模型（live 拉取 + 孤儿禁用，AdminGuard）',
  })
  syncLive() {
    return this.modelsService.syncLiveModels();
  }

  /**
   * GET /api/v1/models/worker-catalog → `{items:[{providerID, modelID, name}]}`
   *
   * worker 通道（`X-Worker-Token` 或用户 JWT）：dsh 引擎据此把平台已配置的**全部**
   * 启用模型声明进 cordis patch，运行时才能识别并 `session/selectModel` 切换。
   *
   * ⚠️ 必须声明在 `@Get(':id')` **之前**，否则 'worker-catalog' 会被 `:id` 捕获。
   */
  @WorkerOrJwtAllowed()
  @UseGuards(WorkerOrJwtGuard)
  @Get('worker-catalog')
  @ApiOperation({
    summary: 'worker 视角的启用模型清单（X-Worker-Token 或用户 JWT）',
  })
  workerCatalog() {
    return this.modelsService.workerCatalog();
  }

  /** GET /api/v1/models/:id → 200 + Model；不存在 → 404 MODEL_NOT_FOUND。 */
  @Get(':id')
  @ApiOperation({ summary: '模型目录详情' })
  findOne(@Param('id') id: string) {
    return this.modelsService.findOne(id);
  }

  /**
   * 创建目录条目（**全体登录成员可创建**，provider-owner）：
   * 归属在 Provider 层（model_providers）：管理员新建 Provider → platform（全员可见）；
   * 普通成员在平台 Provider 下可添加模型，新建 Provider → user（仅本人可见/可选）；
   * 向他人个人 Provider 添加模型 → 403 MODEL_OWNER_FORBIDDEN。
   * POST /api/v1/models {providerID, modelID, name, capabilities?, enabled?} → 201 + Model
   *   providerID+modelID 撞唯一 → 409 MODEL_EXISTS
   */
  @Post()
  @ApiOperation({
    summary:
      '创建模型目录条目（成员可建个人 Provider / 向平台 Provider 加模型）',
  })
  create(@Body() dto: CreateModelDto) {
    return this.modelsService.create(dto);
  }

  /**
   * 批量设置人工选中（Provider 页全选/全关/逐行勾选，AdminGuard）。
   * PATCH /api/v1/models/selected {ids, selected} → 200 {count}；静态段必须
   * 声明在 `@Patch(':id')` 之前，否则 'selected' 会被 id 参数捕获。
   */
  @Patch('selected')
  @UseGuards(WorkspaceAdminGuard)
  @ApiOperation({ summary: '批量设置模型人工选中（全选/全关，AdminGuard）' })
  setSelected(@Body() dto: SetModelSelectedDto) {
    return this.modelsService.setSelected(dto.ids, dto.selected);
  }

  /**
   * 编辑/启停目录条目（部分更新；写授权在 service：平台模型仅管理员，
   * 个人模型仅所有者本人或管理员）。
   * PATCH /api/v1/models/:id {enabled: false, name?, ...} → 200 + Model
   *   不存在 → 404；越权 → 403 MODEL_OWNER_FORBIDDEN；改 providerID/modelID 撞唯一 → 409
   */
  @Patch(':id')
  @ApiOperation({
    summary:
      '更新模型目录条目（编辑/启停；平台模型限管理员，个人模型限所有者）',
  })
  update(@Param('id') id: string, @Body() dto: UpdateModelDto) {
    return this.modelsService.update(id, dto);
  }

  /**
   * 删除目录条目（物理删除，AdminGuard）。
   * DELETE /api/v1/models/:id → 200；不存在 → 404 MODEL_NOT_FOUND
   *   先清理该模型的 WorkerModelAvailability（FK onDelete Restrict）再删 model。
   */
  @Delete(':id')
  @ApiOperation({
    summary: '删除模型目录条目（平台模型限管理员，个人模型限所有者）',
  })
  remove(@Param('id') id: string) {
    return this.modelsService.remove(id);
  }

  /**
   * 保存模型 provider token（AES-256-GCM 加密存储）。
   * POST /api/v1/models/:id/credentials {token, providerID?, targetWorkerIds?} → 201 + 脱敏视图
   *   model 不存在 → 404；body.providerID 与 model 不一致 → 400；同 provider 重复 POST 覆盖更新（幂等）；
   *   targetWorkerIds 非空 → 凭据定向下发到指定 worker；空 → 全量广播。
   */
  @Post(':id/credentials')
  @UseGuards(WorkspaceAdminGuard)
  @ApiOperation({
    summary: '保存模型 provider 凭据（AES-256-GCM 加密存储 + C5 下发）',
  })
  setCredential(@Param('id') id: string, @Body() dto: SetModelCredentialDto) {
    return this.modelsService.setCredential(
      id,
      dto.token,
      dto.providerID,
      dto.targetWorkerIds,
    );
  }

  /**
   * 查询凭据状态（脱敏，成员只读）。
   * GET /api/v1/models/:id/credentials → 200 + {configured, fingerprint, revokedAt, createdAt}
   *   绝不返回明文 token（明文零接触）。
   */
  @Get(':id/credentials')
  @ApiOperation({ summary: '查询模型凭据状态（仅脱敏 fingerprint，无明文）' })
  getCredential(@Param('id') id: string) {
    return this.modelsService.getCredential(id);
  }

  /**
   * 吊销凭据（软撤销）。
   * DELETE /api/v1/models/:id/credentials → 200 + 脱敏视图（revokedAt 已置）
   *   凭据不存在 → 404 MODEL_CREDENTIAL_NOT_FOUND。
   */
  @Delete(':id/credentials')
  @UseGuards(WorkspaceAdminGuard)
  @ApiOperation({ summary: '吊销模型凭据（revokedAt 软撤销）' })
  revokeCredential(@Param('id') id: string) {
    return this.modelsService.revokeCredential(id);
  }
}
