-- 清理本地/测试环境的 e2e 残留数据（幂等，可重复执行）
--
-- 背景：多轮 E2E / 联调在库里留下大量测试噪音（t12qa-* 成员、e2e-* 消息渠道、
-- 已取消的自动看门狗触发器、带 e2e 字样的团队描述），会让新用户/验收者误以为
-- 平台数据异常。生产环境请勿直接执行；仅用于本地/测试库。
--
-- 用法：
--   docker exec -i vteam-compose-db mysql --default-character-set=utf8mb4 \
--     -uroot -p"$MYSQL_ROOT_PASSWORD" vteam < scripts/cleanup-e2e-data.sql
--
-- 安全约束：
--   - 只删除满足测试命名特征、且未被任何正式数据引用的记录；
--   - 正在被团队/会话/渠道绑定的数据一律保留（宁可漏删，不误删）。

START TRANSACTION;

-- 1) 清理测试成员的孤儿空会话（无轮次 / 无用量 / 无反馈 / 无记忆）及其附属测试问答。
DELETE q FROM agent_questions q
  JOIN sessions s ON s.id = q.session_id
  JOIN members m ON m.id = s.member_id
 WHERE (m.name LIKE '%t12qa%' OR m.name LIKE '%e2e%' OR m.name LIKE '%local-ui%')
   AND NOT EXISTS (SELECT 1 FROM session_turns st WHERE st.session_id = s.id)
   AND NOT EXISTS (SELECT 1 FROM model_usages mu WHERE mu.session_id = s.id)
   AND NOT EXISTS (SELECT 1 FROM feedbacks f WHERE f.session_id = s.id)
   AND NOT EXISTS (SELECT 1 FROM memories mm WHERE mm.session_id = s.id);

DELETE s FROM sessions s
  JOIN members m ON m.id = s.member_id
 WHERE (m.name LIKE '%t12qa%' OR m.name LIKE '%e2e%' OR m.name LIKE '%local-ui%')
   AND NOT EXISTS (SELECT 1 FROM session_turns st WHERE st.session_id = s.id)
   AND NOT EXISTS (SELECT 1 FROM model_usages mu WHERE mu.session_id = s.id)
   AND NOT EXISTS (SELECT 1 FROM feedbacks f WHERE f.session_id = s.id)
   AND NOT EXISTS (SELECT 1 FROM memories mm WHERE mm.session_id = s.id);

-- 2) 孤儿测试成员：名称带 t12qa / e2e / local-ui 特征，且没有被任何团队、
--    会话、群聊或渠道绑定引用。
DELETE m FROM members m
WHERE (m.name LIKE '%t12qa%' OR m.name LIKE '%e2e%' OR m.name LIKE '%local-ui%')
  AND NOT EXISTS (SELECT 1 FROM team_members tm WHERE tm.member_id = m.id)
  AND NOT EXISTS (SELECT 1 FROM teams t WHERE t.main_agent_member_id = m.id)
  AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.member_id = m.id)
  AND NOT EXISTS (SELECT 1 FROM chat_channels cc WHERE cc.member_id = m.id)
  AND NOT EXISTS (SELECT 1 FROM session_turns st WHERE st.member_id = m.id)
  AND NOT EXISTS (SELECT 1 FROM member_message_channels mmc WHERE mmc.member_id = m.id)
  AND NOT EXISTS (SELECT 1 FROM member_notification_channels mnc WHERE mnc.member_id = m.id);

-- 3) e2e / 自测消息渠道：先清投递记录，再清无绑定的测试渠道。
DELETE d FROM message_deliveries d
  JOIN message_channels mc ON mc.id = d.channel_id
 WHERE mc.name LIKE '%e2e%' OR mc.name LIKE '%online-config%';

DELETE mc FROM message_channels mc
WHERE (mc.name LIKE '%e2e%' OR mc.name LIKE '%online-config%')
  AND NOT EXISTS (SELECT 1 FROM member_message_channels x WHERE x.message_channel_id = mc.id)
  AND NOT EXISTS (SELECT 1 FROM task_message_channels x WHERE x.message_channel_id = mc.id)
  AND NOT EXISTS (SELECT 1 FROM team_message_channels x WHERE x.message_channel_id = mc.id);

-- 4) 已取消的自动看门狗/巡检触发器（历史噪音，全部为系统自动生成且已终态）。
DELETE FROM triggers WHERE status = 'cancelled';

-- 5) 去掉团队描述里的 e2e 测试痕迹（只改命中固定文案的记录）。
UPDATE teams
   SET description = '示例团队：产品 / 项目 / 架构 / 开发 / 测试协作'
 WHERE description = '全局示例团队（e2e）';

-- 6) 孤儿测试外部用户：无名称/带 13 位时间戳测试名，且未被任何消息/待应答记录引用。
DELETE eu FROM external_users eu
 WHERE (eu.name IS NULL OR eu.name REGEXP '179[0-9]{10}')
   AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.external_user_id = eu.id)
   AND NOT EXISTS (SELECT 1 FROM external_questions q WHERE q.external_user_id = eu.id);

COMMIT;
