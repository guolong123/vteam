import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { ModelCapabilitiesDto } from './model-capabilities.dto';
import { MODEL_ID_PATTERN, MODEL_SLUG_PATTERN } from './create-model.dto';

/**
 * PATCH /models/:id 请求体（C3 目录 CRUD，全可选部分更新）。
 * 改 providerID/modelID 撞 @@unique → service 层 409 MODEL_EXISTS（排除自身）。
 */
export class UpdateModelDto {
  @ApiPropertyOptional({
    description: '模型 provider 标识（slug）',
    example: 'opencode-go',
    maxLength: 64,
  })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  @Matches(MODEL_SLUG_PATTERN, {
    message: 'providerID 需为小写字母/数字/连字符/下划线/点（如 opencode-go）',
  })
  providerID?: string;

  @ApiPropertyOptional({
    description: '模型标识（支持冒号，如 ornith-1.5:9b）',
    example: 'ornith-1.5:9b',
    maxLength: 128,
  })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(128)
  @Matches(MODEL_ID_PATTERN, {
    message: 'modelID 支持冒号（如 ornith-1.5:9b）',
  })
  modelID?: string;

  @ApiPropertyOptional({ description: '模型显示名', maxLength: 128 })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(128)
  name?: string;

  @ApiPropertyOptional({
    description:
      'C8 模型能力声明（limit 上下文/输出 token、reasoning、modalities、options 等；受校验）',
    type: ModelCapabilitiesDto,
  })
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => ModelCapabilitiesDto)
  capabilities?: ModelCapabilitiesDto;

  @ApiPropertyOptional({ description: '是否启用（false=停用）' })
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @ApiPropertyOptional({
    description: '是否人工选中（false=不在团队/agent 等模型下拉中展示）',
  })
  @IsOptional()
  @IsBoolean()
  selected?: boolean;

  @ApiPropertyOptional({
    description: '模型 provider 类型（cloud|local|custom）',
    enum: ['cloud', 'local', 'custom'],
  })
  @IsOptional()
  @IsString()
  @IsIn(['cloud', 'local', 'custom'])
  providerType?: string;

  @ApiPropertyOptional({
    description: '本地/自定义模型 baseUrl（local/custom 需 http(s) URL）',
    maxLength: 512,
  })
  @IsOptional()
  @IsString()
  @MaxLength(512)
  @Matches(/^https?:\/\/.+/, { message: 'baseUrl 需为 http(s) URL' })
  baseUrl?: string;
}
