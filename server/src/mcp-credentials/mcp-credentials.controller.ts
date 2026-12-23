import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Put,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  AuthenticatedUser,
  CurrentUser,
} from '../common/decorators/current-user.decorator';
import { CreateMcpCredentialDto } from './dto/create-mcp-credential.dto';
import { SetMcpCredentialValueDto } from './dto/set-mcp-credential-value.dto';
import { UpdateMcpCredentialDto } from './dto/update-mcp-credential.dto';
import { McpCredentialsService } from './mcp-credentials.service';

/**
 * MCP 凭证管理端点。
 *
 * - 定义：GET/POST/PATCH/DELETE /mcp-credentials
 * - 值：GET/PUT/DELETE /mcp-credentials/:id/values
 *
 * 权限按 scope 在 service 内判定：
 * personal=本人；workspace=空间管理员；platform=平台管理员。
 */
@ApiTags('mcp-credentials')
@ApiBearerAuth()
@Controller('mcp-credentials')
export class McpCredentialsController {
  constructor(private readonly service: McpCredentialsService) {}

  @Get()
  @ApiOperation({ summary: 'MCP 凭证定义列表（兼容旧端点，仅 mcp 类型）' })
  findAll() {
    return this.service.findAll({ type: 'mcp' });
  }

  @Post()
  @ApiOperation({ summary: '创建 MCP 凭证定义（不含值）' })
  create(
    @Body() dto: CreateMcpCredentialDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.create(dto, user.id);
  }

  @Patch(':id')
  @ApiOperation({ summary: '更新凭证定义名称/说明' })
  update(
    @Param('id') id: string,
    @Body() dto: UpdateMcpCredentialDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.update(id, dto, user.id);
  }

  @Delete(':id')
  @ApiOperation({ summary: '删除凭证定义（被 MCP server 引用则 409）' })
  remove(@Param('id') id: string, @CurrentUser() user: AuthenticatedUser) {
    return this.service.remove(id, user.id);
  }

  @Get(':id/values')
  @ApiOperation({ summary: '凭证值列表（personal 仅本人，其余脱敏）' })
  listValues(@Param('id') id: string) {
    return this.service.listValues(id);
  }

  @Put(':id/values')
  @ApiOperation({
    summary: '设置/轮换某主体的凭证值（personal/workspace/platform）',
  })
  setValue(
    @Param('id') id: string,
    @Body() dto: SetMcpCredentialValueDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.setValue(id, dto, user.id);
  }

  @Delete(':id/values/:valueId')
  @ApiOperation({ summary: '删除某主体的凭证值' })
  removeValue(
    @Param('id') id: string,
    @Param('valueId') valueId: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.removeValue(id, valueId, user.id);
  }
}
