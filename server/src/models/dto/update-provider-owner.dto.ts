import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString } from 'class-validator';

export class UpdateProviderOwnerDto {
  @ApiProperty({
    enum: ['platform', 'user'],
    description: 'Provider 所有者类型',
  })
  @IsString()
  @IsIn(['platform', 'user'])
  ownerType!: 'platform' | 'user';

  @ApiPropertyOptional({
    description: 'ownerType=user 时必填：所有者用户 ID',
  })
  @IsOptional()
  @IsString()
  ownerUserId?: string | null;
}
