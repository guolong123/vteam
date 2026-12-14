import { ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';

/** PATCH /mcp-credentials/:id：改定义名称/说明（不改值）。 */
export class UpdateMcpCredentialDto {
  @ApiPropertyOptional({ description: '名称（全局唯一）', maxLength: 64 })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  @Matches(/^[A-Za-z0-9][A-Za-z0-9-_.]*$/, {
    message: 'name 需为字母/数字开头，仅含字母、数字、连字符、下划线、点',
  })
  name?: string;

  @ApiPropertyOptional({ description: '说明', maxLength: 256 })
  @IsOptional()
  @IsString()
  @MaxLength(256)
  description?: string | null;
}
