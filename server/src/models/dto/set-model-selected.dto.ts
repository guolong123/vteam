import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayNotEmpty, IsBoolean, IsString } from 'class-validator';

/** PATCH /models/selected 批量选中/取消（Provider 页全选/全关 + 逐行勾选共用）。 */
export class SetModelSelectedDto {
  @ApiProperty({
    description: '模型 id 列表（md_ 前缀）',
    example: ['md_0000000001', 'md_0000000002'],
    type: [String],
  })
  @ArrayNotEmpty()
  @IsString({ each: true })
  @Type(() => String)
  ids: string[];

  @ApiProperty({ description: 'true=选中（进下拉）/ false=取消选中' })
  @IsBoolean()
  selected: boolean;
}
