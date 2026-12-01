import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import { PaginatedQueryDto } from '../../common/dto/paginated-query.dto';
import {
  PLUGIN_SOURCE_TYPES,
  type PluginSourceType,
} from '../plugins.constants';

export class QueryPluginsDto extends PaginatedQueryDto {
  @ApiPropertyOptional({ description: '按名称模糊搜索', maxLength: 80 })
  @IsOptional()
  @IsString()
  @MaxLength(80)
  name?: string;

  @ApiPropertyOptional({ description: '来源过滤', enum: PLUGIN_SOURCE_TYPES })
  @IsOptional()
  @IsIn(PLUGIN_SOURCE_TYPES)
  sourceType?: PluginSourceType;

  @ApiPropertyOptional({ description: '启用状态过滤' })
  @IsOptional()
  @Transform(({ obj, key }) => {
    const value = obj[key];
    if (value === true || value === 'true') return true;
    if (value === false || value === 'false') return false;
    return value;
  })
  @IsBoolean()
  enabled?: boolean;
}
