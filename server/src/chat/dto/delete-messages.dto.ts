import { ApiProperty } from '@nestjs/swagger';
import { ArrayNotEmpty, IsArray, IsISO8601, IsString } from 'class-validator';

/** 勾选消息物理删除（仅 chats.delete 权限） */
export class DeleteMessagesDto {
  @ApiProperty({ description: '要删除的消息 id 列表' })
  @IsArray()
  @ArrayNotEmpty()
  @IsString({ each: true })
  ids!: string[];
}

/** 按时间范围清理频道消息（仅 chats.delete 权限） */
export class CleanupMessagesDto {
  @ApiProperty({ description: '起始时间（ISO 8601，含）' })
  @IsISO8601()
  from!: string;

  @ApiProperty({ description: '结束时间（ISO 8601，含）' })
  @IsISO8601()
  to!: string;
}
