/**
 * @module server/db/migrate
 * @description 幂等数据库建表脚本，覆盖系统配置、权限隔离、多项目底座、工程量、台账、进度、结算与可编排看板全部 22 张表。
 */

import type { DbClient } from './client.js';

const DDL_STATEMENTS = [
  // 1. 系统配置中心
  `CREATE TABLE IF NOT EXISTS system_configs (
    category TEXT NOT NULL,
    config_key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    encrypted_secrets TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 0,
    updated_by TEXT,
    updated_at TEXT NOT NULL
  )`,

  // 2. 全局用户表
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    display_name TEXT NOT NULL,
    email TEXT DEFAULT '',
    phone TEXT DEFAULT '',
    unit_name TEXT DEFAULT '',
    is_super_admin INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active',
    created_at TEXT NOT NULL
  )`,

  // 3. 第三方身份绑定表（飞书 / OIDC 与本地用户解耦绑定）
  `CREATE TABLE IF NOT EXISTS user_identities (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider TEXT NOT NULL,
    external_id TEXT NOT NULL,
    profile_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    UNIQUE(provider, external_id)
  )`,

  // 4. 外部扩展应用插槽（按全局或项目挂载外部 Web 系统）
  `CREATE TABLE IF NOT EXISTS external_apps (
    id TEXT PRIMARY KEY,
    project_id TEXT,
    name TEXT NOT NULL,
    subtitle TEXT DEFAULT '',
    url TEXT NOT NULL,
    open_mode TEXT NOT NULL DEFAULT 'new_tab',
    allowed_roles_json TEXT NOT NULL DEFAULT '[]',
    sort_order INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
  )`,

  // 5. 多项目主表
  `CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    code TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    owner_org TEXT DEFAULT '',
    project_type TEXT DEFAULT '通用工程',
    description TEXT DEFAULT '',
    planned_start_date TEXT DEFAULT '',
    planned_end_date TEXT DEFAULT '',
    quality_standard TEXT DEFAULT '合格',
    warranty_period TEXT DEFAULT '2年',
    status TEXT NOT NULL DEFAULT 'active',
    settings_json TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  // 6. 项目成员与标段授权范围
  `CREATE TABLE IF NOT EXISTS project_members (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role_code TEXT NOT NULL,
    section_scopes_json TEXT NOT NULL DEFAULT '["ALL"]',
    status TEXT NOT NULL DEFAULT 'active',
    created_at TEXT NOT NULL,
    UNIQUE(project_id, user_id)
  )`,

  // 7. 项目角色模块权限矩阵
  `CREATE TABLE IF NOT EXISTS project_role_permissions (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    role_code TEXT NOT NULL,
    permissions_json TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(project_id, role_code)
  )`,

  // 8. 标段 / 分包主表
  `CREATE TABLE IF NOT EXISTS sections (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    code TEXT NOT NULL,
    name TEXT NOT NULL,
    section_type TEXT NOT NULL DEFAULT '施工',
    region_scope TEXT DEFAULT '',
    contractor TEXT DEFAULT '',
    credit_code TEXT DEFAULT '',
    legal_rep TEXT DEFAULT '',
    pm_name TEXT DEFAULT '',
    pm_phone TEXT DEFAULT '',
    contract_amount REAL NOT NULL DEFAULT 0,
    control_price REAL NOT NULL DEFAULT 0,
    float_rate REAL NOT NULL DEFAULT 0,
    provisional_sum REAL NOT NULL DEFAULT 0,
    safety_fee REAL NOT NULL DEFAULT 0,
    labor_fee REAL NOT NULL DEFAULT 0,
    duration_months REAL NOT NULL DEFAULT 0,
    duration_days INTEGER NOT NULL DEFAULT 0,
    bond_amount REAL NOT NULL DEFAULT 0,
    advance_amount REAL NOT NULL DEFAULT 0,
    planned_start_date TEXT DEFAULT '',
    planned_end_date TEXT DEFAULT '',
    remark TEXT DEFAULT '',
    created_at TEXT NOT NULL,
    UNIQUE(project_id, code)
  )`,

  // 9. 通用作业单元表（替代特定行业硬编码表）
  `CREATE TABLE IF NOT EXISTS work_units (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    section_id TEXT REFERENCES sections(id) ON DELETE SET NULL,
    code TEXT NOT NULL,
    name TEXT NOT NULL,
    region TEXT DEFAULT '',
    drawing_no TEXT DEFAULT '',
    estimated_amount REAL NOT NULL DEFAULT 0,
    current_stage TEXT NOT NULL DEFAULT '未开工',
    stage_dates_json TEXT NOT NULL DEFAULT '{}',
    is_settled INTEGER NOT NULL DEFAULT 0,
    settled_month_id TEXT DEFAULT '',
    planned_start_date TEXT DEFAULT '',
    planned_end_date TEXT DEFAULT '',
    extra_fields_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(project_id, code)
  )`,

  // 10. 工程量清单字典
  `CREATE TABLE IF NOT EXISTS boq_items (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    code TEXT NOT NULL,
    sort_no INTEGER NOT NULL DEFAULT 0,
    category TEXT DEFAULT '通用分部',
    name TEXT NOT NULL,
    spec TEXT DEFAULT '',
    unit TEXT DEFAULT '项',
    unit_price REAL NOT NULL DEFAULT 0,
    work_content TEXT DEFAULT '',
    calc_rule TEXT DEFAULT '',
    extra_fields_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    UNIQUE(project_id, code)
  )`,

  // 11. 标段 × 清单项基线与进度
  `CREATE TABLE IF NOT EXISTS boq_section_baselines (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    section_id TEXT NOT NULL REFERENCES sections(id) ON DELETE CASCADE,
    boq_item_id TEXT NOT NULL REFERENCES boq_items(id) ON DELETE CASCADE,
    unit_price REAL NOT NULL DEFAULT 0,
    baseline_qty REAL NOT NULL DEFAULT 0,
    baseline_amount REAL NOT NULL DEFAULT 0,
    completed_qty REAL NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    UNIQUE(project_id, section_id, boq_item_id)
  )`,

  // 12. 作业单元 × 清单项工程量明细
  `CREATE TABLE IF NOT EXISTS unit_boq_quantities (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    work_unit_id TEXT NOT NULL REFERENCES work_units(id) ON DELETE CASCADE,
    boq_item_id TEXT NOT NULL REFERENCES boq_items(id) ON DELETE CASCADE,
    quantity REAL NOT NULL DEFAULT 0,
    unit_price REAL NOT NULL DEFAULT 0,
    amount REAL NOT NULL DEFAULT 0,
    UNIQUE(project_id, work_unit_id, boq_item_id)
  )`,

  // 13. 项目合同与违约条款库
  `CREATE TABLE IF NOT EXISTS project_clauses (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    clause_no TEXT NOT NULL,
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    penalty_standard TEXT DEFAULT '',
    sort_order INTEGER NOT NULL DEFAULT 0
  )`,

  // 14. 通用登记台账（9类统一业务台账 + 变更审批）
  `CREATE TABLE IF NOT EXISTS ledger_records (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    section_id TEXT REFERENCES sections(id) ON DELETE SET NULL,
    resource_type TEXT NOT NULL,
    title TEXT NOT NULL,
    record_no TEXT DEFAULT '',
    status TEXT DEFAULT '',
    record_date TEXT DEFAULT '',
    due_date TEXT DEFAULT '',
    amount REAL NOT NULL DEFAULT 0,
    work_unit_code TEXT DEFAULT '',
    payload_json TEXT NOT NULL DEFAULT '{}',
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  // 15. 里程碑考核矩阵
  `CREATE TABLE IF NOT EXISTS milestones (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    section_id TEXT NOT NULL REFERENCES sections(id) ON DELETE CASCADE,
    dimension TEXT NOT NULL,
    target_percent INTEGER NOT NULL,
    planned_date TEXT DEFAULT '',
    actual_date TEXT DEFAULT '',
    status TEXT NOT NULL DEFAULT '未到期',
    remark TEXT DEFAULT '',
    updated_at TEXT NOT NULL,
    UNIQUE(project_id, section_id, dimension, target_percent)
  )`,

  // 16. 作业单元进度流转流水
  `CREATE TABLE IF NOT EXISTS unit_progress_logs (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    work_unit_id TEXT NOT NULL REFERENCES work_units(id) ON DELETE CASCADE,
    from_stage TEXT NOT NULL,
    to_stage TEXT NOT NULL,
    is_reset INTEGER NOT NULL DEFAULT 0,
    team_name TEXT DEFAULT '',
    remark TEXT DEFAULT '',
    operator_id TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,

  // 17. 工程量本期填报流水
  `CREATE TABLE IF NOT EXISTS qty_progress_logs (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    baseline_id TEXT NOT NULL REFERENCES boq_section_baselines(id) ON DELETE CASCADE,
    section_id TEXT NOT NULL REFERENCES sections(id) ON DELETE CASCADE,
    boq_item_id TEXT NOT NULL REFERENCES boq_items(id) ON DELETE CASCADE,
    delta_qty REAL NOT NULL,
    total_after REAL NOT NULL,
    report_date TEXT NOT NULL,
    remark TEXT DEFAULT '',
    operator_id TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,

  // 18. 月度结算台账
  `CREATE TABLE IF NOT EXISTS settlement_months (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    section_id TEXT NOT NULL REFERENCES sections(id) ON DELETE CASCADE,
    month TEXT NOT NULL,
    settle_type TEXT NOT NULL DEFAULT '实际',
    status TEXT NOT NULL DEFAULT '已入账',
    qty_amount REAL NOT NULL DEFAULT 0,
    allowance REAL NOT NULL DEFAULT 0,
    output_value REAL NOT NULL DEFAULT 0,
    payable_amount REAL NOT NULL DEFAULT 0,
    advance_deduction REAL NOT NULL DEFAULT 0,
    actual_pay REAL NOT NULL DEFAULT 0,
    rates_snapshot_json TEXT NOT NULL DEFAULT '{}',
    remark TEXT DEFAULT '',
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,

  // 19. 月度结算核验明细行
  `CREATE TABLE IF NOT EXISTS settlement_items (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    settlement_month_id TEXT NOT NULL REFERENCES settlement_months(id) ON DELETE CASCADE,
    work_unit_code TEXT DEFAULT '',
    boq_code TEXT DEFAULT '',
    boq_name TEXT DEFAULT '',
    spec TEXT DEFAULT '',
    unit TEXT DEFAULT '',
    unit_price REAL NOT NULL DEFAULT 0,
    quantity REAL NOT NULL DEFAULT 0,
    amount REAL NOT NULL DEFAULT 0
  )`,

  // 20. 统一图纸 / 影像 / 台账附件表
  `CREATE TABLE IF NOT EXISTS attachments (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    section_id TEXT,
    biz_type TEXT NOT NULL,
    biz_id TEXT NOT NULL,
    stage_tag TEXT DEFAULT '',
    file_name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    file_size INTEGER NOT NULL DEFAULT 0,
    storage_driver TEXT NOT NULL DEFAULT 'local',
    storage_key TEXT NOT NULL,
    uploaded_by TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,

  // 21. 可编排总览视图表
  `CREATE TABLE IF NOT EXISTS project_dashboards (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT DEFAULT '',
    is_default INTEGER NOT NULL DEFAULT 0,
    layout_json TEXT NOT NULL,
    created_by TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  // 22. 系统操作审计日志
  `CREATE TABLE IF NOT EXISTS audit_logs (
    id TEXT PRIMARY KEY,
    project_id TEXT DEFAULT '',
    user_id TEXT NOT NULL,
    action TEXT NOT NULL,
    resource_type TEXT NOT NULL,
    resource_id TEXT DEFAULT '',
    summary TEXT DEFAULT '',
    payload_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  )`,

  // 23. AI 会话历史与草稿持久化表
  `CREATE TABLE IF NOT EXISTS ai_sessions (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    messages_json TEXT NOT NULL DEFAULT '[]',
    drafts_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  // 24. Agent 调用监控与审计流水表
  `CREATE TABLE IF NOT EXISTS ai_call_logs (
    id TEXT PRIMARY KEY,
    project_id TEXT DEFAULT '',
    user_id TEXT NOT NULL,
    scene TEXT NOT NULL,
    mode TEXT NOT NULL,
    model TEXT DEFAULT '',
    tools_json TEXT NOT NULL DEFAULT '[]',
    duration_ms INTEGER NOT NULL DEFAULT 0,
    ok INTEGER NOT NULL DEFAULT 1,
    error_msg TEXT DEFAULT '',
    created_at TEXT NOT NULL
  )`,

  // 25. 自定义文档模板表
  `CREATE TABLE IF NOT EXISTS doc_templates (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    category TEXT DEFAULT '通用文书',
    biz_type TEXT NOT NULL DEFAULT 'general',
    format TEXT NOT NULL,
    description TEXT DEFAULT '',
    file_name TEXT DEFAULT '',
    storage_driver TEXT DEFAULT 'local',
    storage_key TEXT DEFAULT '',
    html_content TEXT DEFAULT '',
    fields_schema_json TEXT NOT NULL DEFAULT '[]',
    seal_slots_json TEXT NOT NULL DEFAULT '[]',
    version INTEGER NOT NULL DEFAULT 1,
    is_active INTEGER NOT NULL DEFAULT 1,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  // 26. 项目电子章库表
  `CREATE TABLE IF NOT EXISTS doc_seals (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    owner_org TEXT DEFAULT '',
    seal_type TEXT DEFAULT '公章',
    storage_driver TEXT NOT NULL DEFAULT 'local',
    storage_key TEXT NOT NULL,
    width_mm REAL NOT NULL DEFAULT 42,
    height_mm REAL NOT NULL DEFAULT 42,
    allowed_roles_json TEXT NOT NULL DEFAULT '["owner_admin"]',
    require_confirm INTEGER NOT NULL DEFAULT 1,
    is_active INTEGER NOT NULL DEFAULT 1,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  // 27. 文档生成与用章归档台账表
  `CREATE TABLE IF NOT EXISTS doc_generations (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    section_id TEXT,
    template_id TEXT NOT NULL,
    template_name TEXT NOT NULL,
    template_version INTEGER NOT NULL DEFAULT 1,
    format TEXT NOT NULL,
    doc_no TEXT DEFAULT '',
    title TEXT NOT NULL,
    biz_type TEXT DEFAULT 'general',
    biz_id TEXT DEFAULT '',
    file_name TEXT NOT NULL,
    storage_driver TEXT NOT NULL DEFAULT 'local',
    storage_key TEXT NOT NULL,
    attachment_id TEXT DEFAULT '',
    seal_ids_json TEXT NOT NULL DEFAULT '[]',
    snapshot_json TEXT NOT NULL DEFAULT '{}',
    rendered_html TEXT DEFAULT '',
    file_sha256 TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,

  // 28. 标段/项目每日速报
  `CREATE TABLE IF NOT EXISTS daily_reports (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    section_id TEXT REFERENCES sections(id) ON DELETE SET NULL,
    report_date TEXT NOT NULL,
    progress_summary TEXT DEFAULT '',
    next_plan TEXT DEFAULT '',
    issue_note TEXT DEFAULT '',
    weather_note TEXT DEFAULT '',
    metrics_json TEXT NOT NULL DEFAULT '{}',
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  // 29. 通用作业单元卡点/问题追踪表
  `CREATE TABLE IF NOT EXISTS unit_issues (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    section_id TEXT REFERENCES sections(id) ON DELETE SET NULL,
    work_unit_id TEXT REFERENCES work_units(id) ON DELETE SET NULL,
    work_unit_code TEXT DEFAULT '',
    work_unit_name TEXT DEFAULT '',
    category TEXT DEFAULT '现场协调',
    severity TEXT NOT NULL DEFAULT '中',
    title TEXT NOT NULL,
    description TEXT DEFAULT '',
    owner_party TEXT DEFAULT '',
    status TEXT NOT NULL DEFAULT '待处理',
    resolution TEXT DEFAULT '',
    reported_by TEXT NOT NULL,
    closed_at TEXT DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  // 30. 内置定时任务表
  `CREATE TABLE IF NOT EXISTS scheduled_tasks (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    task_type TEXT NOT NULL,
    schedule_kind TEXT NOT NULL DEFAULT 'daily',
    run_time TEXT NOT NULL DEFAULT '08:30',
    weekdays_json TEXT NOT NULL DEFAULT '[]',
    day_of_month INTEGER NOT NULL DEFAULT 1,
    run_date TEXT DEFAULT '',
    recipient_mode TEXT NOT NULL DEFAULT 'self',
    recipient_roles_json TEXT NOT NULL DEFAULT '[]',
    prompt TEXT DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    owner_user_id TEXT NOT NULL,
    owner_name TEXT DEFAULT '',
    owner_role TEXT DEFAULT '',
    owner_scopes_json TEXT NOT NULL DEFAULT '["ALL"]',
    last_run_slot TEXT DEFAULT '',
    last_run_at TEXT DEFAULT '',
    last_status TEXT DEFAULT '',
    last_summary TEXT DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  // 31. 定时任务执行日志表
  `CREATE TABLE IF NOT EXISTS scheduled_task_logs (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    task_id TEXT NOT NULL,
    task_name TEXT NOT NULL,
    task_type TEXT NOT NULL,
    trigger_source TEXT NOT NULL DEFAULT 'cron',
    ok INTEGER NOT NULL DEFAULT 1,
    summary TEXT DEFAULT '',
    output_preview TEXT DEFAULT '',
    error_msg TEXT DEFAULT '',
    duration_ms INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )`,

  // 32. 多租户开放 API Key 表（仅存储 SHA-256 哈希，不存明文）
  `CREATE TABLE IF NOT EXISTS api_keys (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    key_prefix TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    permission_mode TEXT NOT NULL DEFAULT 'read',
    section_scopes_json TEXT NOT NULL DEFAULT '["ALL"]',
    rate_limit_per_min INTEGER NOT NULL DEFAULT 60,
    expires_at TEXT DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    last_used_at TEXT DEFAULT '',
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,

  // 33. 开放 API 调用监控审计表
  `CREATE TABLE IF NOT EXISTS api_access_logs (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    api_key_id TEXT NOT NULL,
    agent_label TEXT DEFAULT '',
    method TEXT NOT NULL,
    path TEXT NOT NULL,
    module TEXT DEFAULT 'overview',
    status_code INTEGER NOT NULL DEFAULT 200,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    trace_id TEXT DEFAULT '',
    created_at TEXT NOT NULL
  )`,

  // 34. 项目自定义角色定义表
  `CREATE TABLE IF NOT EXISTS project_custom_roles (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    role_code TEXT NOT NULL,
    role_name TEXT NOT NULL,
    description TEXT DEFAULT '',
    created_at TEXT NOT NULL,
    UNIQUE(project_id, role_code)
  )`,

  // 35. 单用户模块级权限微调覆写表
  `CREATE TABLE IF NOT EXISTS project_user_overrides (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    overrides_json TEXT NOT NULL DEFAULT '{}',
    updated_at TEXT NOT NULL,
    UNIQUE(project_id, user_id)
  )`,

  // 36. 用户反馈 / Issue 工单表
  `CREATE TABLE IF NOT EXISTS user_feedback (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    feedback_no TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT '功能建议',
    module_name TEXT DEFAULT '通用',
    priority TEXT NOT NULL DEFAULT '中',
    title TEXT NOT NULL,
    description TEXT DEFAULT '',
    page_path TEXT DEFAULT '',
    attachment_ids_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT '待受理',
    reply_text TEXT DEFAULT '',
    replied_by TEXT DEFAULT '',
    replied_at TEXT DEFAULT '',
    created_by TEXT NOT NULL,
    created_by_name TEXT DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  // 关键高频查询索引
  `CREATE INDEX IF NOT EXISTS idx_sections_proj ON sections(project_id)`,
  `CREATE INDEX IF NOT EXISTS idx_units_proj_sec ON work_units(project_id, section_id)`,
  `CREATE INDEX IF NOT EXISTS idx_boq_proj ON boq_items(project_id)`,
  `CREATE INDEX IF NOT EXISTS idx_ledger_proj_type ON ledger_records(project_id, resource_type)`,
  `CREATE INDEX IF NOT EXISTS idx_attach_proj_biz ON attachments(project_id, biz_type, biz_id)`,
  `CREATE INDEX IF NOT EXISTS idx_audit_proj_time ON audit_logs(project_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_ai_sessions_user ON ai_sessions(project_id, user_id, updated_at)`,
  `CREATE INDEX IF NOT EXISTS idx_ai_logs_time ON ai_call_logs(created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_doc_tpl_proj ON doc_templates(project_id, biz_type)`,
  `CREATE INDEX IF NOT EXISTS idx_doc_seal_proj ON doc_seals(project_id, is_active)`,
  `CREATE INDEX IF NOT EXISTS idx_doc_gen_proj ON doc_generations(project_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_daily_reports_proj_date ON daily_reports(project_id, report_date)`,
  `CREATE INDEX IF NOT EXISTS idx_unit_issues_proj_status ON unit_issues(project_id, status)`,
  `CREATE INDEX IF NOT EXISTS idx_sched_tasks_proj ON scheduled_tasks(project_id, enabled)`,
  `CREATE INDEX IF NOT EXISTS idx_sched_logs_proj_time ON scheduled_task_logs(project_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_api_keys_proj ON api_keys(project_id, enabled)`,
  `CREATE INDEX IF NOT EXISTS idx_api_logs_proj_time ON api_access_logs(project_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_feedback_proj_time ON user_feedback(project_id, created_at)`,

  // 37. 通用施工规划批次表（rolling 滚动计划 / baseline 基准计划）
  `CREATE TABLE IF NOT EXISTS plan_batches (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    section_id TEXT NOT NULL REFERENCES sections(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    plan_type TEXT NOT NULL DEFAULT 'rolling',
    status TEXT NOT NULL DEFAULT 'active',
    params_json TEXT NOT NULL DEFAULT '{}',
    unit_count INTEGER NOT NULL DEFAULT 0,
    start_date TEXT DEFAULT '',
    end_date TEXT DEFAULT '',
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  // 38. 通用施工规划明细表
  `CREATE TABLE IF NOT EXISTS plan_items (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    batch_id TEXT NOT NULL REFERENCES plan_batches(id) ON DELETE CASCADE,
    section_id TEXT NOT NULL REFERENCES sections(id) ON DELETE CASCADE,
    work_unit_id TEXT REFERENCES work_units(id) ON DELETE SET NULL,
    work_unit_code TEXT DEFAULT '',
    work_unit_name TEXT DEFAULT '',
    difficulty_score REAL NOT NULL DEFAULT 0,
    difficulty_level TEXT NOT NULL DEFAULT '低',
    seq_order INTEGER NOT NULL DEFAULT 0,
    planned_start_date TEXT DEFAULT '',
    planned_end_date TEXT DEFAULT '',
    planned_days INTEGER NOT NULL DEFAULT 0,
    remark TEXT DEFAULT ''
  )`,

  // 39. 外部云表格 / Webhook 同步连接器表
  `CREATE TABLE IF NOT EXISTS external_sync_connectors (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    section_id TEXT REFERENCES sections(id) ON DELETE SET NULL,
    name TEXT NOT NULL,
    connector_type TEXT NOT NULL DEFAULT 'http_json',
    webhook_url TEXT NOT NULL,
    encrypted_token TEXT DEFAULT '',
    sheet_name TEXT DEFAULT '',
    header_map_json TEXT NOT NULL DEFAULT '{}',
    sync_target TEXT NOT NULL DEFAULT 'unit_progress',
    enabled INTEGER NOT NULL DEFAULT 1,
    last_sync_at TEXT DEFAULT '',
    last_status TEXT DEFAULT '',
    last_summary TEXT DEFAULT '',
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  // 40. 外部同步执行日志表
  `CREATE TABLE IF NOT EXISTS external_sync_logs (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    connector_id TEXT NOT NULL,
    connector_name TEXT DEFAULT '',
    ok INTEGER NOT NULL DEFAULT 1,
    rows_read INTEGER NOT NULL DEFAULT 0,
    rows_applied INTEGER NOT NULL DEFAULT 0,
    summary TEXT DEFAULT '',
    error_msg TEXT DEFAULT '',
    duration_ms INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )`,

  `CREATE INDEX IF NOT EXISTS idx_plan_batches_proj ON plan_batches(project_id, section_id, status)`,
  `CREATE INDEX IF NOT EXISTS idx_plan_items_batch ON plan_items(batch_id, seq_order)`,
  `CREATE INDEX IF NOT EXISTS idx_plan_items_proj ON plan_items(project_id, work_unit_id)`,
  `CREATE INDEX IF NOT EXISTS idx_ext_sync_proj ON external_sync_connectors(project_id)`,
  `CREATE INDEX IF NOT EXISTS idx_ext_sync_logs_proj ON external_sync_logs(project_id, created_at)`,

  // 41. 项目级规划方法 Skill 覆盖与自定义 Skill 表（内置 Skill 未覆盖时直接读出厂预设存档）
  `CREATE TABLE IF NOT EXISTS planning_skills (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    skill_id TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT DEFAULT '',
    method TEXT NOT NULL DEFAULT 'cpm_wbs',
    engineering_categories_json TEXT NOT NULL DEFAULT '[]',
    trigger_hint TEXT DEFAULT '',
    system_prompt TEXT NOT NULL DEFAULT '',
    default_phases_json TEXT NOT NULL DEFAULT '[]',
    risk_checklist_json TEXT NOT NULL DEFAULT '[]',
    default_params_json TEXT NOT NULL DEFAULT '{}',
    is_builtin INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1,
    updated_by TEXT DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(project_id, skill_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_plan_skills_proj ON planning_skills(project_id)`,
];

/** 幂等补齐已有数据表新增列（兼容 SQLite 与 PostgreSQL 双驱动） */
async function ensureColumn(db: DbClient, table: string, column: string, columnDef: string): Promise<void> {
  try {
    await db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${columnDef}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
    if (msg.includes('duplicate column') || msg.includes('already exists')) return;
    throw err;
  }
}

/**
 * 执行幂等建表、增量列迁移与索引迁移
 */
export async function runMigrations(db: DbClient): Promise<void> {
  for (const ddl of DDL_STATEMENTS) {
    await db.exec(ddl);
  }
  // v0.3.0 文档中心与电子签章 2.0 增量列升级
  await ensureColumn(db, 'doc_templates', 'tags_json', `TEXT NOT NULL DEFAULT '[]'`);
  await ensureColumn(db, 'doc_seals', 'section_id', `TEXT`);
  await ensureColumn(db, 'doc_seals', 'allowed_user_ids_json', `TEXT NOT NULL DEFAULT '[]'`);
  await ensureColumn(db, 'doc_seals', 'pin_hash', `TEXT NOT NULL DEFAULT ''`);
  await ensureColumn(db, 'doc_generations', 'verify_code', `TEXT NOT NULL DEFAULT ''`);
  await ensureColumn(db, 'doc_generations', 'status', `TEXT NOT NULL DEFAULT 'issued'`);
  await ensureColumn(db, 'doc_generations', 'void_reason', `TEXT NOT NULL DEFAULT ''`);
  await ensureColumn(db, 'doc_generations', 'voided_by', `TEXT NOT NULL DEFAULT ''`);
  await ensureColumn(db, 'doc_generations', 'voided_at', `TEXT NOT NULL DEFAULT ''`);
  await ensureColumn(db, 'doc_generations', 'placements_json', `TEXT NOT NULL DEFAULT '[]'`);
  // v0.5.0 外部应用上下文透传与作业单元可选坐标列
  await ensureColumn(db, 'external_apps', 'pass_context', `INTEGER NOT NULL DEFAULT 0`);
  await ensureColumn(db, 'work_units', 'lng', `REAL`);
  await ensureColumn(db, 'work_units', 'lat', `REAL`);

  // v0.6.0 通用 Agent 施工规划引擎增量列升级
  await ensureColumn(db, 'plan_batches', 'plan_level', `TEXT NOT NULL DEFAULT 'phase'`);
  await ensureColumn(db, 'plan_batches', 'method', `TEXT NOT NULL DEFAULT 'cpm_wbs'`);
  await ensureColumn(db, 'plan_batches', 'skill_id', `TEXT NOT NULL DEFAULT ''`);
  await ensureColumn(db, 'plan_batches', 'baseline_version', `INTEGER NOT NULL DEFAULT 1`);
  await ensureColumn(db, 'plan_batches', 'ai_rationale', `TEXT NOT NULL DEFAULT ''`);

  // 兼容存量库：允许 plan_items.work_unit_id 为 NULL（支撑独立 WBS 阶段/里程碑工作包）
  if (db.dialect === 'sqlite') {
    const cols = await db.query<{ name: string; notnull: number }>(`PRAGMA table_info(plan_items)`);
    const wuCol = cols.find((c) => c.name === 'work_unit_id');
    if (wuCol && Number(wuCol.notnull) === 1) {
      await db.exec(`ALTER TABLE plan_items RENAME TO _plan_items_old_v05`);
      await db.exec(`CREATE TABLE plan_items (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        batch_id TEXT NOT NULL REFERENCES plan_batches(id) ON DELETE CASCADE,
        section_id TEXT NOT NULL REFERENCES sections(id) ON DELETE CASCADE,
        work_unit_id TEXT REFERENCES work_units(id) ON DELETE SET NULL,
        work_unit_code TEXT DEFAULT '',
        work_unit_name TEXT DEFAULT '',
        difficulty_score REAL NOT NULL DEFAULT 0,
        difficulty_level TEXT NOT NULL DEFAULT '低',
        seq_order INTEGER NOT NULL DEFAULT 0,
        planned_start_date TEXT DEFAULT '',
        planned_end_date TEXT DEFAULT '',
        planned_days INTEGER NOT NULL DEFAULT 0,
        remark TEXT DEFAULT ''
      )`);
      await db.exec(`INSERT INTO plan_items (
        id, project_id, batch_id, section_id, work_unit_id, work_unit_code, work_unit_name,
        difficulty_score, difficulty_level, seq_order, planned_start_date, planned_end_date, planned_days, remark
      ) SELECT id, project_id, batch_id, section_id, work_unit_id, work_unit_code, work_unit_name,
        difficulty_score, difficulty_level, seq_order, planned_start_date, planned_end_date, planned_days, remark
      FROM _plan_items_old_v05`);
      await db.exec(`DROP TABLE _plan_items_old_v05`);
      await db.exec(`CREATE INDEX IF NOT EXISTS idx_plan_items_batch ON plan_items(batch_id, seq_order)`);
      await db.exec(`CREATE INDEX IF NOT EXISTS idx_plan_items_proj ON plan_items(project_id, work_unit_id)`);
    }
  } else {
    try {
      await db.exec(`ALTER TABLE plan_items ALTER COLUMN work_unit_id DROP NOT NULL`);
    } catch {
      // PG 已为可空时忽略
    }
  }

  await ensureColumn(db, 'plan_items', 'task_key', `TEXT NOT NULL DEFAULT ''`);
  await ensureColumn(db, 'plan_items', 'group_name', `TEXT NOT NULL DEFAULT ''`);
  await ensureColumn(db, 'plan_items', 'predecessors_json', `TEXT NOT NULL DEFAULT '[]'`);
  await ensureColumn(db, 'plan_items', 'is_critical', `INTEGER NOT NULL DEFAULT 0`);
  await ensureColumn(db, 'plan_items', 'total_float_days', `INTEGER NOT NULL DEFAULT 0`);
  await ensureColumn(db, 'plan_items', 'actual_start_date', `TEXT NOT NULL DEFAULT ''`);
  await ensureColumn(db, 'plan_items', 'actual_end_date', `TEXT NOT NULL DEFAULT ''`);
  await ensureColumn(db, 'plan_items', 'actual_pct', `REAL NOT NULL DEFAULT 0`);
  await ensureColumn(db, 'plan_items', 'readiness_json', `TEXT NOT NULL DEFAULT '{}'`);
  await ensureColumn(db, 'plan_items', 'assignee', `TEXT NOT NULL DEFAULT ''`);

  // v0.8.0 开放 Agent API 客户端版本观测增量列（SQLite / PostgreSQL 双驱动幂等兼容）
  await ensureColumn(db, 'api_access_logs', 'client_version', `TEXT NOT NULL DEFAULT ''`);
  await ensureColumn(db, 'api_access_logs', 'version_status', `TEXT NOT NULL DEFAULT 'unknown'`);
  await ensureColumn(db, 'api_access_logs', 'is_deprecated', `INTEGER NOT NULL DEFAULT 0`);
}
