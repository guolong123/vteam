import {
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  Matches,
} from 'class-validator';

/** 更新用户通知设置 DTO（全部字段可选，只更新传入项）。 */
export class UpdateNotificationSettingsDto {
  @IsOptional()
  @IsBoolean()
  mentionMe?: boolean;

  @IsOptional()
  @IsBoolean()
  mentionAll?: boolean;

  @IsOptional()
  @IsBoolean()
  groupStopped?: boolean;

  @IsOptional()
  @IsBoolean()
  quietEnabled?: boolean;

  @IsOptional()
  @IsString()
  @Matches(/^\d{2}:\d{2}$/, { message: 'quietFrom 须为 HH:mm' })
  quietFrom?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{2}:\d{2}$/, { message: 'quietTo 须为 HH:mm' })
  quietTo?: string;
}

/** 绑定/更新渠道绑定 DTO。 */
export class BindNotificationChannelDto {
  @IsString()
  notificationChannelId!: string;

  @IsOptional()
  @IsBoolean()
  mentionEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  groupStoppedEnabled?: boolean;
}

/** 列表查询 DTO。 */
export class ListNotificationsQueryDto {
  @IsOptional()
  @IsIn(['mention', 'group_all_stopped'])
  type?: string;

  @IsOptional()
  @IsIn(['unread', 'read'])
  status?: 'unread' | 'read';

  @IsOptional()
  limit?: number;
}
