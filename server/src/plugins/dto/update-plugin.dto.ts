import { ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsObject,
  IsString,
  MaxLength,
  ValidateIf,
} from 'class-validator';

export class UpdatePluginDto {
  @ApiPropertyOptional({ description: '插件展示名', maxLength: 80 })
  @ValidateIf((_object, value) => value !== undefined)
  @IsString()
  @MaxLength(80)
  name?: string;

  @ApiPropertyOptional({ description: '插件说明', maxLength: 500 })
  @ValidateIf((_object, value) => value !== undefined)
  @IsString()
  @MaxLength(500)
  description?: string;

  @ApiPropertyOptional({
    description: 'npm/Git 插件新来源；file 来源请使用文件替换接口',
    maxLength: 2000,
  })
  @ValidateIf((_object, value) => value !== undefined)
  @IsString()
  @MaxLength(2000)
  sourceSpec?: string;

  @ApiPropertyOptional({
    description: 'OpenCode 插件 options（JSON 对象）',
    type: Object,
  })
  @ValidateIf((_object, value) => value !== undefined)
  @IsObject()
  options?: Record<string, unknown>;

  @ApiPropertyOptional({ description: '是否启用' })
  @ValidateIf((_object, value) => value !== undefined)
  @IsBoolean()
  enabled?: boolean;
}
