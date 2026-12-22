import { test, expect } from "@playwright/test";

/**
 * team-user-members 团队用户成员管理（Todo 6）
 * =============================================
 * - 新建临时团队 → 按用户 ID 添加用户成员 → 断言行出现 → 移除 → 断言消失 → 清理团队
 * - 失败行内展示，不跳转
 * - 登录态：storageState（auth.setup.ts 真实表单登录 seed-admin）
 */
test.describe("team-user-members 团队用户成员管理", () => {
  test("team-user-members 添加/移除往返", async ({ page, request }) => {
    const login = await request.post("/api/v1/auth/login", {
      data: { username: "seed-admin", password: "Admin@123456" },
    });
    expect(login.ok()).toBeTruthy();
    const { accessToken } = await login.json();
    const headers = { Authorization: `Bearer ${accessToken}` };

    // 被添加用户：seed-member（经 /users?search 解析出 userId；该接口挂 AdminGuard，seed-admin 可调）
    const found = await request.get("/api/v1/users?search=seed-member&pageSize=5", { headers });
    expect(found.ok()).toBeTruthy();
    const users = ((await found.json()) as { items: { id: string; username: string }[] }).items ?? [];
    const target = users.find((u) => u.username === "seed-member") ?? users[0];
    expect(target?.id).toBeTruthy();
    const targetUserId = target.id as string;

    // 新建临时团队（创建者即 owner；成员至少 1 个 Agent 实例以满足建团队约束）
    const teamsResponse = await request.get("/api/v1/teams?name=vteam开发团队&pageSize=100", { headers });
    expect(teamsResponse.ok()).toBeTruthy();
    const teams = ((await teamsResponse.json()) as {
      items: { id: string; members?: { agentId: string }[] }[];
    }).items ?? [];
    const seedTeam = teams[0];
    expect(seedTeam).toBeTruthy();
    const agentId = seedTeam?.members?.[0]?.agentId;
    expect(agentId).toBeTruthy();
    // roleId became mandatory in the team-member API; resolve the matching live role
    // instead of coupling this fixture to a seed id.
    const rolesResponse = await request.get("/api/v1/agent-roles?pageSize=100", { headers });
    expect(rolesResponse.ok()).toBeTruthy();
    const roles = ((await rolesResponse.json()) as { items: { id: string; defaultAgentId: string | null }[] }).items ?? [];
    const roleId = roles.find((role) => role.defaultAgentId === agentId)?.id;
    expect(roleId).toBeTruthy();
    const created = await request.post("/api/v1/teams", {
      headers,
      data: { name: `e2e-UserMembers-${Date.now()}`, members: [{ agentId, roleId }], mainAgentMemberId: "0" },
    });
    expect(created.ok()).toBeTruthy();
    const teamId = ((await created.json()) as { id: string }).id;
    expect(teamId).toBeTruthy();

    try {
      await page.goto(`/teams/${teamId}`);
      await expect(page.getByTestId("team-detail-root")).toBeVisible();
      await expect(page.getByTestId("user-members-section")).toBeVisible();
      // 创建者即 owner 已在列表（后端建团队即写 owner 行），故初始非空
      await expect(page.getByTestId("user-members-empty")).toHaveCount(0);
      const ownerRow = page.getByTestId("user-member-row").filter({ hasText: "u_seed_admin" });
      await expect(ownerRow).toBeVisible();
      await expect(ownerRow.getByTestId("user-member-role")).toContainText("owner");
      // Agent 成员区不受影响
      await expect(page.getByTestId("member-row").first()).toBeVisible();

      // 添加用户成员：下拉列出**当前空间**的用户（不再手输 ID）
      const userSelect = page.getByTestId("user-member-userid-select");
      await expect(userSelect).toBeVisible();
      // 候选里应包含目标用户（option value = userId）
      await expect(userSelect.locator(`option[value="${targetUserId}"]`)).toHaveCount(1);
      await userSelect.selectOption(targetUserId);
      await page.getByTestId("user-member-add-confirm").click();
      const row = page.getByTestId("user-member-row").filter({ hasText: targetUserId });
      await expect(row).toBeVisible();
      await expect(row.getByTestId("user-member-role")).toContainText("member");
      await expect(page.getByTestId("user-member-error")).toHaveCount(0);
      expect(page.url()).toContain(`/teams/${teamId}`);

      // 已加入的用户不再出现在候选里（下拉自动排除，避免「选了必报错」）
      await expect(userSelect.locator(`option[value="${targetUserId}"]`)).toHaveCount(0);

      // 移除用户成员（owner 创建者行保留，故列表非空）
      await row.getByTestId("user-member-remove").click();
      await expect(page.getByTestId("user-member-row").filter({ hasText: targetUserId })).toHaveCount(0);
      await expect(page.getByTestId("user-members-empty")).toHaveCount(0);
      await expect(ownerRow).toBeVisible();
      expect(page.url()).toContain(`/teams/${teamId}`);
    } finally {
      await request.delete(`/api/v1/teams/${teamId}`, { headers });
    }
  });
});
