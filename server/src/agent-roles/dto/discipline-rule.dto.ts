import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsInt, IsOptional, IsString, Min } from 'class-validator';

/**
 * 纪律固定提示条目（`AgentRole.disciplineRules` 数组元素）。
 * 形状与读路径 `src/common/discipline-rules.ts` 的 `DisciplineRule` 一致。
 */
export class DisciplineRuleDto {
  @ApiProperty({
    description:
      '纪律提示正文：前置到 user 消息周期性重复注入（如「只协调不执行」）。空白 = 保存时丢弃',
  })
  @IsString()
  prompt!: string;

  @ApiPropertyOptional({
    description: '注入频率：0=关闭；1=每条用户消息；N≥2=每 N 条一次。缺省 3',
    default: 3,
    minimum: 0,
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  every?: number;
}
