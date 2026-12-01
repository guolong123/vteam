import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import { PLUGIN_STATUSES, type PluginStatus } from '../plugins.constants';

/** Worker 心跳携带的单插件状态；server 按 worker 空间校验后 upsert。 */
export class PluginWorkerStateInput {
  @ApiProperty({ description: '插件 id' })
  @IsString()
  pluginId: string;

  @ApiProperty({ description: '安装状态', enum: PLUGIN_STATUSES })
  @IsIn(PLUGIN_STATUSES)
  status: PluginStatus;

  @ApiPropertyOptional({ description: '已安装版本', maxLength: 128 })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  installedVersion?: string;

  @ApiPropertyOptional({ description: '最新版本', maxLength: 128 })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  latestVersion?: string;

  @ApiPropertyOptional({ description: '是否有更新' })
  @IsOptional()
  @IsBoolean()
  updateAvailable?: boolean;

  @ApiPropertyOptional({ description: '失败原因', maxLength: 2000 })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  error?: string;
}
