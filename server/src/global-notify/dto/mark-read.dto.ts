import { IsArray, IsOptional, IsString } from 'class-validator';

/** 批量已读 DTO（ids 缺省 = 全部未读）。 */
export class MarkReadDto {
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  ids?: string[];
}
