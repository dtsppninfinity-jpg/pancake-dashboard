-- 2026-12-29-reply-scripts.sql — หน้า "ข้อความตอบลูกค้า" (PE-357)
--
-- ทำไม: ฝ่ายขายกรอกข้อความตอบลูกค้าไว้ใน Google Sheet 2 ไฟล์ (Step การตอบ / Bot บิ้ว) แก้แล้วไม่มีใครรู้ว่าแก้ตรงไหน
-- ย้ายมาอยู่บนเว็บ และเก็บประวัติทุกครั้งที่แก้: ใคร เมื่อไร ยูนิตไหน ขั้นไหน ข้อความหรือรูปไหน จากอะไรเป็นอะไร
--
-- โครง: ชุด (reply_sets) → ขั้น/คำถาม (reply_rows) → ข้อความกับรูปเรียงตามลำดับ (reply_items)
--   แก้ทุกอย่างผ่านฟังก์ชัน reply_edit ตัวเดียว: เปลี่ยนข้อมูล + เขียนประวัติ อยู่ใน transaction เดียวกัน
--   (แก้สำเร็จแต่ประวัติหาย หรือกลับกัน จึงเกิดไม่ได้) · ลบ = ติดเวลา deleted_at ไม่ลบแถวจริง กดเอากลับมาได้
--
-- รัน 1 ครั้งใน Supabase → SQL Editor (รันซ้ำได้ ไม่พัง ข้อมูลเดิมไม่หาย)

/* ---------------- ตาราง ---------------- */

create table if not exists reply_units (
  unit text primary key,                              -- รหัสยูนิต เช่น U26
  name text not null default ''                       -- ชื่อสินค้าที่โชว์คู่กับรหัส
);

create table if not exists reply_sets (
  id         bigserial   primary key,
  unit       text        not null,
  kind       text        not null check (kind in ('step', 'bot')),   -- step = Step การตอบ · bot = Bot บิ้ว
  name       text        not null default 'ชุดหลัก',                  -- ยูนิตหนึ่งมีได้หลายชุด (เช่น CN / PN)
  pos        int         not null default 0,
  created_at timestamptz not null default now(),
  deleted_at timestamptz
);

create table if not exists reply_rows (
  id         bigserial   primary key,
  set_id     bigint      not null references reply_sets(id),
  pos        int         not null default 0,
  name       text        not null default '',         -- step: ชื่อขั้น ('' = ใช้เลขลำดับ) · bot: คำถามจากลูกค้า
  keywords   text        not null default '',         -- bot: คีย์เวิร์ด คั่นด้วย ,
  banned     text        not null default '',         -- bot: คำที่ห้ามมี คั่นด้วย ,
  note       text        not null default '',
  rev        int         not null default 1,          -- รุ่นของช่องชื่อ/คีย์เวิร์ด/หมายเหตุ — จับว่ามีคนแก้ตัดหน้า
  created_at timestamptz not null default now(),
  deleted_at timestamptz
);

create table if not exists reply_items (
  id         bigserial   primary key,
  row_id     bigint      not null references reply_rows(id),
  pos        int         not null default 0,
  kind       text        not null check (kind in ('t', 'i')),        -- t = ข้อความ · i = รูป
  val        text        not null default '',         -- ข้อความ หรือรหัสไฟล์ใน Google Drive
  w          int,                                     -- ขนาดรูป ใช้จองที่ก่อนรูปโหลด (ไม่รู้ = ว่าง)
  h          int,
  rev        int         not null default 1,
  created_at timestamptz not null default now(),
  deleted_at timestamptz
);

create table if not exists reply_history (
  id        bigserial   primary key,
  at        timestamptz not null default now(),
  by_user   text        not null default '',          -- username (ใช้แยกว่าของตัวเองหรือของคนอื่น)
  by_name   text        not null default '',          -- ชื่อที่แสดงตอนนั้น
  unit      text        not null,
  kind      text        not null,
  set_id    bigint      not null,
  set_name  text        not null default '',
  row_id    bigint,
  row_name  text        not null default '',
  item_id   bigint,
  item_kind text        not null default '',
  label     text        not null default '',          -- 'ข้อความ 3' / 'รูป 2' ณ ตอนที่แก้
  action    text        not null,
  before    text,
  after     text,
  meta      jsonb       not null default '{}'::jsonb  -- ขนาดรูปเดิม/ใหม่ {"b":[w,h],"a":[w,h]}
);

create table if not exists reply_seen (
  username text        primary key,
  last_id  bigint      not null default 0,            -- กด "ดูครบแล้ว" ถึงประวัติข้อไหน
  at       timestamptz not null default now()
);

create index if not exists reply_sets_unit_idx on reply_sets (unit, kind, pos);
create index if not exists reply_rows_set_idx on reply_rows (set_id, pos);
create index if not exists reply_items_row_idx on reply_items (row_id, pos);
create index if not exists reply_history_unit_idx on reply_history (unit, id desc);
create index if not exists reply_history_item_idx on reply_history (item_id, id desc) where item_id is not null;

comment on table reply_history is 'ประวัติการแก้ข้อความตอบลูกค้า — เขียนโดยฟังก์ชัน reply_edit เท่านั้น ห้ามแก้หรือลบแถว';

/* ---------------- ตัวช่วยภายใน (ลงท้ายด้วย _ ) ---------------- */

-- ชื่อขั้นที่คนอ่านรู้เรื่อง: ไม่ได้ตั้งชื่อ = 'ขั้นที่ n' ตามลำดับที่เห็นบนจอ
create or replace function reply_row_name_(r reply_rows) returns text
language sql stable set search_path = public as $$
  select case when btrim(r.name) <> '' then btrim(r.name) else
    'ขั้นที่ ' || (select count(*) from reply_rows x where x.set_id = r.set_id
                  and (x.deleted_at is null or x.id = r.id) and (x.pos, x.id) <= (r.pos, r.id)) end
$$;

create or replace function reply_label_(i reply_items) returns text
language sql stable set search_path = public as $$
  select case i.kind when 'i' then 'รูป ' else 'ข้อความ ' end ||
    (select count(*) from reply_items x where x.row_id = i.row_id and x.kind = i.kind
       and (x.deleted_at is null or x.id = i.id) and (x.pos, x.id) <= (i.pos, i.id))
$$;

create or replace function reply_log_(
  p jsonb, s reply_sets, r reply_rows, i reply_items, p_label text, p_action text, p_before text, p_after text, p_meta jsonb
) returns bigint
language sql set search_path = public as $$
  insert into reply_history (by_user, by_name, unit, kind, set_id, set_name, row_id, row_name, item_id, item_kind, label, action, before, after, meta)
  values (coalesce(p->>'user', ''), coalesce(p->>'name', ''), s.unit, s.kind, s.id, s.name,
          r.id, case when r.id is null then '' else reply_row_name_(r) end,
          i.id, coalesce(i.kind, ''), coalesce(p_label, ''), p_action, p_before, p_after, coalesce(p_meta, '{}'::jsonb))
  returning id
$$;

create or replace function reply_row_json_(r reply_rows) returns jsonb
language sql stable set search_path = public as $$
  select jsonb_build_object('id', r.id, 'n', r.name, 'kw', r.keywords, 'ban', r.banned, 'note', r.note, 'rev', r.rev,
    'it', coalesce((select jsonb_agg(jsonb_build_object('id', i.id, 'k', i.kind, 'v', i.val, 'w', i.w, 'h', i.h, 'rev', i.rev) order by i.pos, i.id)
                    from reply_items i where i.row_id = r.id and i.deleted_at is null), '[]'::jsonb))
$$;

-- 1 แถวประวัติ + ที่อยู่ยังมีไหม (alive = กดไปดูได้) + ย้อนกลับได้ไหม (revert)
create or replace function reply_hist_json_(h reply_history, p_user text) returns jsonb
language sql stable set search_path = public as $$
  select jsonb_build_object(
    'id', h.id, 'at', h.at, 'by', h.by_name, 'mine', h.by_user = p_user, 'unit', h.unit, 'kind', h.kind,
    'setId', h.set_id, 'setName', h.set_name, 'rowId', h.row_id, 'rowName', h.row_name,
    'itemId', h.item_id, 'itemKind', h.item_kind, 'label', h.label, 'action', h.action,
    'before', h.before, 'after', h.after, 'meta', h.meta,
    'alive', s.deleted_at is null and r.id is not null and r.deleted_at is null,
    'itemAlive', s.deleted_at is null and r.id is not null and r.deleted_at is null and i.id is not null and i.deleted_at is null,
    'revert', case
      when h.action in ('text', 'image') then s.deleted_at is null and r.deleted_at is null and i.deleted_at is null and i.val is distinct from h.before
      when h.action = 'add'     then s.deleted_at is null and r.deleted_at is null and i.deleted_at is null
      when h.action = 'del'     then s.deleted_at is null and r.deleted_at is null and i.deleted_at is not null
      when h.action = 'name'    then s.deleted_at is null and r.deleted_at is null and r.name is distinct from h.before
      when h.action = 'kw'      then s.deleted_at is null and r.deleted_at is null and r.keywords is distinct from h.before
      when h.action = 'ban'     then s.deleted_at is null and r.deleted_at is null and r.banned is distinct from h.before
      when h.action = 'note'    then s.deleted_at is null and r.deleted_at is null and r.note is distinct from h.before
      when h.action = 'row_add' then s.deleted_at is null and r.deleted_at is null
      when h.action = 'row_del' then s.deleted_at is null and r.deleted_at is not null
      when h.action = 'set_name' then s.deleted_at is null and s.name is distinct from h.before
      when h.action = 'set_add' then s.deleted_at is null
      when h.action = 'set_del' then s.deleted_at is not null
      else false end)
  from reply_sets s
  left join reply_rows r on r.id = h.row_id
  left join reply_items i on i.id = h.item_id
  where s.id = h.set_id
$$;

/* ---------------- อ่าน ---------------- */

-- ทั้งยูนิตในคำขอเดียว · p = {unit, def, user, since} · since ตรงกับ stamp ปัจจุบัน = ตอบสั้น ๆ ว่าไม่มีอะไรเปลี่ยน (ประหยัด egress)
create or replace function reply_load(p jsonb) returns jsonb
language plpgsql stable set search_path = public as $$
declare
  v_user text := coalesce(p->>'user', '');
  v_unit text := coalesce(p->>'unit', '');   -- '' = ให้เลือกเอง: ยูนิตของคนเปิด (def) ถ้ามีข้อความแล้ว ไม่งั้นยูนิตแรก
  v_seen bigint := coalesce((select last_id from reply_seen where username = v_user), 0);
  v_max  bigint := coalesce((select max(id) from reply_history), 0);
  v_stamp text;
begin
  if v_unit = '' then
    v_unit := coalesce(
      (select unit from reply_sets where deleted_at is null and unit = p->>'def' limit 1),
      (select unit from reply_sets where deleted_at is null
        order by length(regexp_replace(unit, '\d.*$', '')), nullif(regexp_replace(unit, '\D', '', 'g'), '')::int nulls last, unit limit 1), '');
  end if;
  v_stamp := v_unit || '|' || v_max || '|' || v_seen || '|' || (select count(*) from reply_sets where deleted_at is null);
  if p->>'since' = v_stamp then return jsonb_build_object('unchanged', true, 'stamp', v_stamp); end if;
  return jsonb_build_object(
    'stamp', v_stamp, 'unit', v_unit, 'maxId', v_max, 'seenId', v_seen,
    'units', coalesce((select jsonb_agg(jsonb_build_object('u', x.unit, 'name', coalesce(n.name, ''), 'fresh', coalesce(f.c, 0)))
      from (select distinct unit from reply_sets where deleted_at is null) x
      left join reply_units n on n.unit = x.unit
      left join (select unit, count(*) c from reply_history where id > v_seen and by_user <> v_user group by unit) f on f.unit = x.unit), '[]'::jsonb),
    'freshTotal', (select count(*) from reply_history where id > v_seen and by_user <> v_user),
    'sets', coalesce((select jsonb_agg(jsonb_build_object('id', s.id, 'kind', s.kind, 'name', s.name, 'rows',
        coalesce((select jsonb_agg(reply_row_json_(r) order by r.pos, r.id) from reply_rows r where r.set_id = s.id and r.deleted_at is null), '[]'::jsonb))
      order by s.pos, s.id) from reply_sets s where s.unit = v_unit and s.deleted_at is null), '[]'::jsonb),
    -- 100 ครั้งล่าสุดของยูนิต + 3 ครั้งล่าสุดของทุกข้อความ/รูป/ขั้น (ของที่แก้นานแล้วต้องไม่ขึ้นว่า "ยังไม่มีใครแก้")
    'hist', coalesce((select jsonb_agg(reply_hist_json_(x.h, v_user) order by (x.h).id desc)
      from (select h, row_number() over (order by h.id desc) a, row_number() over (partition by h.row_id, h.item_id order by h.id desc) b
            from reply_history h where h.unit = v_unit) x
      where x.a <= 100 or ((x.h).row_id is not null and x.b <= 3)), '[]'::jsonb));
end $$;

-- หน้าประวัติรวม · p = {user, unit, by, type, before, limit} · before = เลขข้อสุดท้ายที่โชว์แล้ว (โหลดเพิ่ม)
create or replace function reply_hist(p jsonb) returns jsonb
language plpgsql stable set search_path = public as $$
declare
  v_user text := coalesce(p->>'user', '');
  v_lim  int  := least(greatest(coalesce((p->>'limit')::int, 30), 1), 100);
  v_type text := coalesce(p->>'type', '');
  v_rows jsonb;
begin
  select coalesce(jsonb_agg(reply_hist_json_(h, v_user) order by h.id desc), '[]'::jsonb) into v_rows
  from (select * from reply_history x
        where (coalesce(p->>'unit', '') = '' or x.unit = p->>'unit')
          and (coalesce(p->>'by', '') = '' or x.by_name = p->>'by')
          and (coalesce((p->>'before')::bigint, 0) = 0 or x.id < (p->>'before')::bigint)
          and (v_type = '' or (v_type = 'text' and x.action = 'text') or (v_type = 'image' and x.action = 'image')
            or (v_type = 'ad' and x.action in ('add', 'del', 'row_add', 'row_del', 'set_add', 'set_del'))
            or (v_type = 'ot' and x.action in ('name', 'kw', 'ban', 'note', 'move', 'row_move', 'set_name')))
        order by x.id desc limit v_lim + 1) h;
  return jsonb_build_object(
    'rows', case when jsonb_array_length(v_rows) > v_lim then v_rows - v_lim else v_rows end,
    'more', jsonb_array_length(v_rows) > v_lim,
    'people', (select coalesce(jsonb_agg(n order by n), '[]'::jsonb) from (select distinct by_name n from reply_history where by_name <> '') d));
end $$;

create or replace function reply_badge(p jsonb) returns int
language sql stable set search_path = public as $$
  select count(*)::int from reply_history
  where id > coalesce((select last_id from reply_seen where username = p->>'user'), 0) and by_user <> coalesce(p->>'user', '')
$$;

-- "ดูครบแล้ว" · คืนเลขเดิมให้ปุ่มเลิกทำ
create or replace function reply_mark_seen(p jsonb) returns jsonb
language plpgsql set search_path = public as $$
declare v_old bigint := coalesce((select last_id from reply_seen where username = p->>'user'), 0);
begin
  insert into reply_seen (username, last_id, at)
  values (p->>'user', least(greatest((p->>'id')::bigint, 0), coalesce((select max(id) from reply_history), 0)), now())
  on conflict (username) do update set last_id = excluded.last_id, at = now();
  return jsonb_build_object('ok', true, 'prev', v_old);
end $$;

/* ---------------- เขียน ---------------- */

-- แก้ทุกอย่างผ่านตัวนี้ · p = {op, user, name, ...} · คืน {ok, histId, setId, rowId, itemId, row} หรือ {code: 'gone' | 'conflict' | 'edge'}
create or replace function reply_edit(p jsonb) returns jsonb
language plpgsql set search_path = public as $$
declare
  v_op   text := p->>'op';
  v_id   bigint := (p->>'id')::bigint;
  v_val  text := coalesce(p->>'val', '');
  v_dir  int := case when (p->>'dir')::int < 0 then -1 else 1 end;
  v_f    text := p->>'field';
  v_old  text;
  v_at   timestamptz;
  v_hist bigint;
  v_lab  text;
  n1 int; n2 int; v_nb bigint;
  s reply_sets; r reply_rows; i reply_items; h reply_history; c reply_sets; cr reply_rows;
begin
  -- ทีละคำขอ: เลขประวัติจะเรียงตามเวลาบันทึกจริงเสมอ ("ดูครบแล้ว" จึงไม่ข้ามรายการที่บันทึกเสร็จทีหลังแต่ได้เลขน้อยกว่า)
  perform pg_advisory_xact_lock(20261229);

  -- ย้อนกลับ = แปลงเป็นคำสั่งแก้ธรรมดา จะได้มีประวัติของการย้อนด้วย
  if v_op = 'revert' then
    select * into h from reply_history where id = v_id;
    if not found then return jsonb_build_object('code', 'gone'); end if;
    -- strict = ปุ่ม "เลิกทำ" ที่เพิ่งกด: ระหว่างนั้นมีคนอื่นแก้จุดเดียวกันต่อแล้ว ห้ามทับ (ปุ่มในประวัติไม่ส่ง strict — ตั้งใจกลับไปใช้ของเก่า)
    if (p->>'strict')::boolean then
      select x.by_name, x.at into v_old, v_at from reply_history x
        where x.id > h.id and x.by_user <> coalesce(p->>'user', '') and x.action not in ('move', 'row_move') and case
          when h.item_id is not null then x.item_id = h.item_id
          when h.action = 'row_add' then x.row_id = h.row_id
          when h.row_id is not null then x.row_id = h.row_id and x.action = h.action
          when h.action = 'set_add' then x.set_id = h.set_id
          else x.set_id = h.set_id and x.action = h.action end
        order by x.id desc limit 1;
      if found then return jsonb_build_object('code', 'conflict', 'by', v_old, 'at', v_at); end if;
    end if;
    if h.action in ('text', 'image') then
      v_op := 'item_update'; v_id := h.item_id; v_val := coalesce(h.before, '');
      p := (p - 'rev') || jsonb_build_object('w', h.meta->'b'->0, 'h', h.meta->'b'->1);
    elsif h.action = 'add' then v_op := 'item_delete'; v_id := h.item_id; p := p - 'rev';
    elsif h.action = 'del' then v_op := 'item_restore'; v_id := h.item_id;
    elsif h.action in ('name', 'kw', 'ban', 'note') then v_op := 'row_set'; v_id := h.row_id; v_f := h.action; v_val := coalesce(h.before, ''); p := p - 'rev';
    elsif h.action = 'row_add' then v_op := 'row_delete'; v_id := h.row_id;
    elsif h.action = 'row_del' then v_op := 'row_restore'; v_id := h.row_id;
    elsif h.action = 'set_name' then v_op := 'set_name'; v_id := h.set_id; v_val := coalesce(h.before, '');
    elsif h.action = 'set_del' then v_op := 'set_restore'; v_id := h.set_id;
    elsif h.action = 'set_add' then v_op := 'set_delete'; v_id := h.set_id;
    else return jsonb_build_object('code', 'gone'); end if;
  end if;

  /* ---- โหลดของที่จะแก้ + เช็คว่ายังอยู่ ---- */
  if v_op like 'item\_%' then
    if v_op = 'item_add' then
      select * into r from reply_rows where id = (p->>'rowId')::bigint;
    else
      select * into i from reply_items where id = v_id;
      if not found or (i.deleted_at is not null) <> (v_op = 'item_restore') then return jsonb_build_object('code', 'gone'); end if;
      select * into r from reply_rows where id = i.row_id;
    end if;
    if r.id is null or r.deleted_at is not null then return jsonb_build_object('code', 'gone'); end if;
  elsif v_op in ('row_set', 'row_delete', 'row_restore', 'row_move') then
    select * into r from reply_rows where id = v_id;
    if not found or (r.deleted_at is not null) <> (v_op = 'row_restore') then return jsonb_build_object('code', 'gone'); end if;
  end if;
  if r.id is not null then select * into s from reply_sets where id = r.set_id;
  elsif v_op = 'row_add' and p->>'setId' is not null then select * into s from reply_sets where id = (p->>'setId')::bigint;
  elsif v_op like 'set\_%' and v_op <> 'set_add' then select * into s from reply_sets where id = v_id; end if;
  if s.id is null and v_op not in ('row_add', 'set_add') or s.id is null and p->>'setId' is not null and v_op = 'row_add'
     or (s.deleted_at is not null) <> (v_op = 'set_restore') and s.id is not null then
    return jsonb_build_object('code', 'gone');
  end if;

  /* ---- ข้อความ / รูป ---- */
  if v_op = 'item_update' then
    if i.val = v_val then return jsonb_build_object('ok', true, 'noop', true, 'rowId', r.id, 'setId', s.id, 'row', reply_row_json_(r)); end if;
    if p->>'rev' is not null and (p->>'rev')::int <> i.rev then
      select * into h from reply_history where item_id = i.id order by id desc limit 1;
      return jsonb_build_object('code', 'conflict', 'by', h.by_name, 'at', h.at);
    end if;
    update reply_items set val = v_val, w = (p->>'w')::int, h = (p->>'h')::int, rev = rev + 1 where id = i.id;
    v_hist := reply_log_(p, s, r, i, reply_label_(i), case i.kind when 'i' then 'image' else 'text' end, i.val, v_val,
      case i.kind when 'i' then jsonb_build_object('b', jsonb_build_array(i.w, i.h), 'a', jsonb_build_array((p->>'w')::int, (p->>'h')::int)) end);

  elsif v_op = 'item_add' then
    insert into reply_items (row_id, pos, kind, val, w, h)
    values (r.id, (select coalesce(max(pos), 0) + 1 from reply_items where row_id = r.id), p->>'kind', v_val, (p->>'w')::int, (p->>'h')::int)
    returning * into i;
    v_hist := reply_log_(p, s, r, i, reply_label_(i), 'add', null, i.val, jsonb_build_object('a', jsonb_build_array(i.w, i.h)));

  elsif v_op = 'item_delete' then
    if p->>'rev' is not null and (p->>'rev')::int <> i.rev then
      select * into h from reply_history where item_id = i.id order by id desc limit 1;
      return jsonb_build_object('code', 'conflict', 'by', h.by_name, 'at', h.at);
    end if;
    v_lab := reply_label_(i);
    update reply_items set deleted_at = now(), rev = rev + 1 where id = i.id;
    v_hist := reply_log_(p, s, r, i, v_lab, 'del', i.val, null, jsonb_build_object('b', jsonb_build_array(i.w, i.h)));

  elsif v_op = 'item_restore' then
    update reply_items set deleted_at = null, rev = rev + 1 where id = i.id returning * into i;
    v_hist := reply_log_(p, s, r, i, reply_label_(i), 'add', null, i.val, jsonb_build_object('a', jsonb_build_array(i.w, i.h)));

  elsif v_op = 'item_move' then
    update reply_items t set pos = q.rn from (select id, row_number() over (order by pos, id) rn from reply_items where row_id = r.id and deleted_at is null) q where q.id = t.id;
    select * into i from reply_items where id = i.id;
    n1 := i.pos; n2 := n1 + v_dir;
    select id into v_nb from reply_items where row_id = r.id and deleted_at is null and pos = n2;
    if v_nb is null then return jsonb_build_object('code', 'edge'); end if;
    v_lab := reply_label_(i);
    update reply_items set pos = case id when i.id then n2 else n1 end where id in (i.id, v_nb);
    v_hist := reply_log_(p, s, r, i, v_lab, 'move', 'ลำดับที่ ' || n1, 'ลำดับที่ ' || n2, null);

  /* ---- ขั้น / คำถาม ---- */
  elsif v_op = 'row_set' then
    v_old := case v_f when 'name' then r.name when 'kw' then r.keywords when 'ban' then r.banned when 'note' then r.note end;
    if v_old is null then raise exception 'reply_edit: unknown field %', v_f; end if;
    if v_old = v_val then return jsonb_build_object('ok', true, 'noop', true, 'rowId', r.id, 'setId', s.id, 'row', reply_row_json_(r)); end if;
    if p->>'rev' is not null and (p->>'rev')::int <> r.rev then
      select * into h from reply_history where row_id = r.id and item_id is null order by id desc limit 1;
      return jsonb_build_object('code', 'conflict', 'by', h.by_name, 'at', h.at);
    end if;
    update reply_rows set rev = rev + 1,
      name     = case v_f when 'name' then v_val else name end,
      keywords = case v_f when 'kw'   then v_val else keywords end,
      banned   = case v_f when 'ban'  then v_val else banned end,
      note     = case v_f when 'note' then v_val else note end
    where id = r.id;
    -- เปลี่ยนชื่อ: ประวัติเก็บชื่อเดิมเป็นที่อยู่ (r ยังเป็นค่าก่อนแก้) คนอ่านจึงรู้ว่าขั้นไหนถูกเปลี่ยนชื่อ
    v_hist := reply_log_(p, s, r, null, null, v_f, v_old, v_val, null);

  elsif v_op = 'row_add' then
    if s.id is null then   -- เปิดหน้าตอนยูนิตนี้ยังไม่มีชุด: ระหว่างนั้นคนอื่นอาจเพิ่งเริ่มไปแล้ว = ใช้ชุดนั้น ไม่สร้างซ้ำ
      select * into s from reply_sets where unit = p->>'unit' and kind = p->>'kind' and deleted_at is null order by pos, id limit 1;
    end if;
    if s.id is null then   -- ยูนิตนี้ยังไม่มีชุดของแท็บนี้เลย
      insert into reply_sets (unit, kind, pos) values (p->>'unit', p->>'kind', 1) returning * into s;
    end if;
    insert into reply_rows (set_id, pos, name) values (s.id, (select coalesce(max(pos), 0) + 1 from reply_rows where set_id = s.id), v_val) returning * into r;
    v_hist := reply_log_(p, s, r, null, null, 'row_add', null, reply_row_name_(r), null);

  elsif v_op = 'row_delete' then
    v_lab := reply_row_name_(r);
    v_hist := reply_log_(p, s, r, null, null, 'row_del',
      v_lab || ' (' || (select count(*) filter (where kind = 't') || ' ข้อความ ' || count(*) filter (where kind = 'i') || ' รูป' from reply_items where row_id = r.id and deleted_at is null) || ')', null, null);
    update reply_rows set deleted_at = now(), rev = rev + 1 where id = r.id;

  elsif v_op = 'row_restore' then
    update reply_rows set deleted_at = null, rev = rev + 1 where id = r.id returning * into r;
    v_hist := reply_log_(p, s, r, null, null, 'row_add', null, reply_row_name_(r), null);

  elsif v_op = 'row_move' then
    v_lab := reply_row_name_(r);
    update reply_rows t set pos = q.rn from (select id, row_number() over (order by pos, id) rn from reply_rows where set_id = s.id and deleted_at is null) q where q.id = t.id;
    select * into r from reply_rows where id = r.id;
    n1 := r.pos; n2 := n1 + v_dir;
    select id into v_nb from reply_rows where set_id = s.id and deleted_at is null and pos = n2;
    if v_nb is null then return jsonb_build_object('code', 'edge'); end if;
    v_hist := reply_log_(p, s, r, null, null, 'row_move', 'ลำดับที่ ' || n1, 'ลำดับที่ ' || n2, null);
    update reply_rows set pos = case id when r.id then n2 else n1 end where id in (r.id, v_nb);

  /* ---- ชุด ---- */
  elsif v_op = 'set_add' then
    insert into reply_sets (unit, kind, name, pos)
    values (p->>'unit', p->>'kind', v_val, (select coalesce(max(pos), 0) + 1 from reply_sets where unit = p->>'unit' and kind = p->>'kind')) returning * into s;
    if p->>'copyFrom' is not null then
      select * into c from reply_sets where id = (p->>'copyFrom')::bigint and deleted_at is null and kind = s.kind;
      if c.id is null then raise exception 'reply_edit: copy source is gone'; end if;
      for cr in select * from reply_rows where set_id = c.id and deleted_at is null order by pos, id loop
        insert into reply_rows (set_id, pos, name, keywords, banned, note) values (s.id, cr.pos, cr.name, cr.keywords, cr.banned, cr.note) returning id into v_nb;
        insert into reply_items (row_id, pos, kind, val, w, h) select v_nb, x.pos, x.kind, x.val, x.w, x.h from reply_items x where x.row_id = cr.id and x.deleted_at is null order by x.pos, x.id;
      end loop;
    end if;
    v_hist := reply_log_(p, s, null, null, null, 'set_add', null, s.name || case when c.id is null then '' else ' (คัดลอกจาก ' || c.name || ')' end, null);

  elsif v_op = 'set_name' then
    if s.name = v_val then return jsonb_build_object('ok', true, 'noop', true, 'setId', s.id); end if;
    update reply_sets set name = v_val where id = s.id;
    v_hist := reply_log_(p, s, null, null, null, 'set_name', s.name, v_val, null);

  elsif v_op = 'set_delete' then
    update reply_sets set deleted_at = now() where id = s.id;
    v_hist := reply_log_(p, s, null, null, null, 'set_del', s.name || ' (' || (select count(*) from reply_rows where set_id = s.id and deleted_at is null) || case s.kind when 'bot' then ' คำถาม)' else ' ขั้น)' end, null, null);

  elsif v_op = 'set_restore' then
    update reply_sets set deleted_at = null where id = s.id;
    v_hist := reply_log_(p, s, null, null, null, 'set_add', null, s.name, null);

  else raise exception 'reply_edit: unknown op %', v_op;
  end if;

  if r.id is not null then select * into r from reply_rows where id = r.id; end if;
  return jsonb_build_object('ok', true, 'histId', v_hist, 'unit', s.unit, 'kind', s.kind, 'setId', s.id, 'rowId', r.id, 'itemId', i.id,
    'row', case when r.id is not null and r.deleted_at is null then reply_row_json_(r) end,
    'hist', (select reply_hist_json_(x, coalesce(p->>'user', '')) from reply_history x where x.id = v_hist));
end $$;

/* ---------------- ย้ายข้อมูลจากชีตครั้งแรก ---------------- */

-- p = [{u, name, sets: [{kind, name, rows: [{n, kw, ban, note, it: [{k, v, w, h}]}]}]}] · ทั้งก้อนใน transaction เดียว
-- มีข้อมูลอยู่แล้ว (แม้ถูกลบไปแล้ว) = ไม่ทำอะไร กันกดซ้ำแล้วทับของที่ทีมแก้บนเว็บ · ของที่ย้ายมาไม่นับเป็นการแก้ จึงไม่มีประวัติ
create or replace function reply_import(p jsonb) returns jsonb
language plpgsql set search_path = public as $$
declare u jsonb; s jsonb; r jsonb; n_set int; n_row int; v_set bigint; v_row bigint;
begin
  perform pg_advisory_xact_lock(20261229);
  if exists (select 1 from reply_sets) then return jsonb_build_object('ok', false, 'code', 'not_empty'); end if;
  for u in select x from jsonb_array_elements(p) x loop
    insert into reply_units (unit, name) values (u->>'u', coalesce(u->>'name', ''))
      on conflict (unit) do update set name = excluded.name;
    n_set := 0;
    for s in select x from jsonb_array_elements(u->'sets') with ordinality t(x, o) order by o loop
      n_set := n_set + 1;
      insert into reply_sets (unit, kind, name, pos) values (u->>'u', s->>'kind', s->>'name', n_set) returning id into v_set;
      n_row := 0;
      for r in select x from jsonb_array_elements(s->'rows') with ordinality t(x, o) order by o loop
        n_row := n_row + 1;
        insert into reply_rows (set_id, pos, name, keywords, banned, note)
          values (v_set, n_row, coalesce(r->>'n', ''), coalesce(r->>'kw', ''), coalesce(r->>'ban', ''), coalesce(r->>'note', '')) returning id into v_row;
        insert into reply_items (row_id, pos, kind, val, w, h)
          select v_row, o, x->>'k', x->>'v', (x->>'w')::int, (x->>'h')::int from jsonb_array_elements(r->'it') with ordinality t(x, o) order by o;
      end loop;
    end loop;
  end loop;
  return jsonb_build_object('ok', true, 'units', (select count(*) from reply_units), 'sets', (select count(*) from reply_sets),
    'rows', (select count(*) from reply_rows), 'items', (select count(*) from reply_items));
end $$;

/* ---------------- สิทธิ์ ---------------- */

-- อ่าน/เขียนจากฝั่งเซิร์ฟเวอร์ด้วย service role เท่านั้น (เหมือนตารางอื่นในระบบ) — ใครแก้ได้ตัดสินใน lib/api/replyscripts.ts
alter table reply_units   enable row level security;
alter table reply_sets    enable row level security;
alter table reply_rows    enable row level security;
alter table reply_items   enable row level security;
alter table reply_history enable row level security;
alter table reply_seen    enable row level security;

-- ฟังก์ชันใน public เรียกผ่าน API สาธารณะของ Supabase ได้โดยปริยาย — ปิดให้เหลือเฉพาะ service role
do $$
declare f record; g text;
begin
  for f in select oid::regprocedure as sig from pg_proc where pronamespace = 'public'::regnamespace and proname like 'reply\_%' loop
    execute format('revoke all on function %s from public', f.sig);
    foreach g in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = g) then execute format('revoke all on function %s from %I', f.sig, g); end if;
    end loop;
    if exists (select 1 from pg_roles where rolname = 'service_role') then execute format('grant execute on function %s to service_role', f.sig); end if;
  end loop;
end $$;

notify pgrst, 'reload schema';
