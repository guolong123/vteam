import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsObject,
  IsString,
  ValidateIf,
  MaxLength,
} from 'class-validator';
import {
  PLUGIN_SOURCE_TYPES,
  type PluginSourceType,
} from '../plugins.constants';

export class CreatePluginDto {
  @ApiProperty({ description: '插件展示名', maxLength: 80 })
  @IsString()
  @MaxLength(80)
  name: string;

  @ApiPropertyOptional({ description: '插件说明', maxLength: 500 })
  @ValidateIf((_object, value) => value !== undefined)
  @IsString()
  @MaxLength(500)
  description?: string;

  @ApiProperty({ description: '来源类型', enum: PLUGIN_SOURCE_TYPES })
  @IsIn(PLUGIN_SOURCE_TYPES)
  sourceType: PluginSourceType;

  @ApiPropertyOptional({
    description: 'npm package spec 或 Git package spec；file 来源留空',
    maxLength: 2000,
  })
  @ValidateIf((_object, value) => value !== undefined)
  @IsString()
  @MaxLength(2000)
  sourceSpec?: string;

  @ApiPropertyOptional({
    description:
      'OpenCode 插件 options（JSON 对象；multipart 可传 JSON 字符串）',
    type: Object,
  })
  @ValidateIf((_object, value) => value !== undefined)
  @Transform(({ obj, key }) => {
    const value = obj[key];
    if (typeof value !== 'string') return value;
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  })
  @IsObject()
  options?: Record<string, unknown>;

  @ApiPropertyOptional({ description: '是否启用', default: true })
  @ValidateIf((_object, value) => value !== undefined)
  @Transform(({ obj, key }) => {
    const value = obj[key];
    if (value === true || value === 'true') return true;
    if (value === false || value === 'false') return false;
    return value;
  })
  @IsBoolean()
  enabled?: boolean;
}
