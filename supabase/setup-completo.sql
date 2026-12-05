-- ARCHIVO GENERADO: las migraciones de supabase/migrations/ en orden, para pegar de una
-- sola vez en Supabase → SQL Editor. No lo edites a mano: edita las migraciones.

-- ============================================================
-- 20261025000001_esquema_inicial.sql
-- ============================================================

-- Esquema inicial: hogar, miembros, cuentas, categorías, presupuestos,
-- transacciones y reglas. Todo protegido con Row Level Security.

-- ---------------------------------------------------------------------------
-- Tipos
-- ---------------------------------------------------------------------------
create type public.category_scope as enum ('compartida', 'personal', 'ambas');
create type public.budget_group  as enum ('necesidades', 'deseos', 'ahorro');
create type public.budget_mode   as enum ('fijo', 'resto');
create type public.account_type  as enum ('debito', 'credito', 'efectivo', 'otro');
create type public.tx_status     as enum ('pendiente', 'identificado', 'ignorado');
create type public.tx_scope      as enum ('compartido', 'personal');
create type public.tx_kind       as enum ('gasto', 'ingreso', 'transferencia_interna', 'pago_tarjeta', 'liquidacion');
create type public.tx_source     as enum ('email', 'notificacion', 'csv', 'manual');

-- ---------------------------------------------------------------------------
-- Tablas
-- ---------------------------------------------------------------------------
create table public.households (
  id              uuid primary key default gen_random_uuid(),
  name            text not null default 'Nuestro hogar',
  -- Compras diferidas: 'completa' (en la fecha de compra) o 'cuota' (fase 3)
  deferred_mode   text not null default 'completa' check (deferred_mode in ('completa', 'cuota')),
  target_needs    numeric(4,3) not null default 0.5,
  target_wants    numeric(4,3) not null default 0.3,
  target_savings  numeric(4,3) not null default 0.2,
  created_at      timestamptz not null default now()
);

create table public.members (
  id                 uuid primary key default gen_random_uuid(),
  household_id       uuid not null references public.households(id) on delete cascade,
  user_id            uuid unique references auth.users(id) on delete set null,
  email              text not null,
  display_name       text not null,
  -- Ingreso fijo mensual; se edita a mano cuando cambie.
  monthly_income     bigint not null default 0 check (monthly_income >= 0),
  -- Descuentos fijos que se restan antes de calcular el % (ej. cuota de especialización).
  income_deductions  bigint not null default 0 check (income_deductions >= 0),
  deductions_note    text,
  created_at         timestamptz not null default now(),
  unique (household_id, email)
);
create index on public.members (lower(email));

create table public.accounts (
  id               uuid primary key default gen_random_uuid(),
  household_id     uuid not null references public.households(id) on delete cascade,
  owner_member_id  uuid not null references public.members(id) on delete cascade,
  name             text not null,
  type             public.account_type not null,
  -- Solo los últimos 4 dígitos. Nunca el número completo.
  last4            char(4) check (last4 ~ '^[0-9]{4}$'),
  is_active        boolean not null default true,
  created_at       timestamptz not null default now()
);
create index on public.accounts (household_id);

create table public.categories (
  id            uuid primary key default gen_random_uuid(),
  household_id  uuid not null references public.households(id) on delete cascade,
  name          text not null,
  scope         public.category_scope not null default 'ambas',
  budget_group  public.budget_group not null,
  -- Palabras alternativas para el dictado ("uber", "taxi" → Transporte)
  aliases       text[] not null default '{}',
  sort_order    int not null default 0,
  is_active     boolean not null default true,
  created_at    timestamptz not null default now(),
  unique (household_id, name)
);

-- Presupuesto mensual por categoría. member_id null = presupuesto compartido;
-- con member_id = presupuesto personal de esa persona.
create table public.budgets (
  id               uuid primary key default gen_random_uuid(),
  household_id     uuid not null references public.households(id) on delete cascade,
  category_id      uuid not null references public.categories(id) on delete cascade,
  member_id        uuid references public.members(id) on delete cascade,
  mode             public.budget_mode not null default 'fijo',
  amount           bigint not null default 0 check (amount >= 0),
  remainder_share  numeric(4,3) not null default 0 check (remainder_share between 0 and 1),
  created_at       timestamptz not null default now()
);
create unique index budgets_unique on public.budgets (category_id, coalesce(member_id, '00000000-0000-0000-0000-000000000000'::uuid));

create table public.transactions (
  id                      uuid primary key default gen_random_uuid(),
  household_id            uuid not null references public.households(id) on delete cascade,
  occurred_on             date not null,              -- fecha contable (Bogotá)
  occurred_at             timestamptz,                -- fecha y hora exacta si la conocemos
  amount                  bigint not null check (amount > 0),
  merchant                text,
  raw_description         text,
  account_id              uuid references public.accounts(id) on delete set null,
  paid_by_member_id       uuid not null references public.members(id),
  counterparty_member_id  uuid references public.members(id), -- solo para liquidaciones
  source                  public.tx_source not null default 'manual',
  status                  public.tx_status not null default 'pendiente',
  scope                   public.tx_scope,
  category_id             uuid references public.categories(id) on delete set null,
  kind                    public.tx_kind not null default 'gasto',
  installments            int check (installments > 0),
  dedupe_hash             text,
  raw_payload             jsonb,
  notes                   text,
  created_by              uuid references auth.users(id) default auth.uid(),
  identified_by           uuid references auth.users(id),
  identified_at           timestamptz,
  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now(),
  -- Un gasto identificado necesita ámbito y categoría
  constraint identified_complete check (
    status <> 'identificado'
    or kind not in ('gasto', 'ingreso')
    or (scope is not null and (category_id is not null or kind = 'ingreso'))
  ),
  constraint settlement_has_counterparty check (kind <> 'liquidacion' or counterparty_member_id is not null)
);
create unique index transactions_dedupe on public.transactions (household_id, dedupe_hash) where dedupe_hash is not null;
create index on public.transactions (household_id, status, occurred_on desc);
create index on public.transactions (household_id, occurred_on);

create table public.rules (
  id            uuid primary key default gen_random_uuid(),
  household_id  uuid not null references public.households(id) on delete cascade,
  pattern       text not null,              -- el comercio "contiene" este texto
  scope         public.tx_scope,
  category_id   uuid references public.categories(id) on delete cascade,
  kind          public.tx_kind,
  priority      int not null default 0,
  hits          int not null default 0,
  created_by    uuid references auth.users(id) default auth.uid(),
  created_at    timestamptz not null default now(),
  unique (household_id, pattern)
);

-- updated_at automático
create function public.touch_updated_at() returns trigger language plpgsql as $$
begin new.updated_at := now(); return new; end $$;
create trigger transactions_touch before update on public.transactions
  for each row execute function public.touch_updated_at();

-- ---------------------------------------------------------------------------
-- Seguridad: solo los miembros del hogar ven y editan sus datos
-- ---------------------------------------------------------------------------
create function public.my_household_ids() returns setof uuid
  language sql stable security definer set search_path = public as $$
  select household_id from public.members where user_id = auth.uid()
$$;

alter table public.households   enable row level security;
alter table public.members      enable row level security;
alter table public.accounts     enable row level security;
alter table public.categories   enable row level security;
alter table public.budgets      enable row level security;
alter table public.transactions enable row level security;
alter table public.rules        enable row level security;

create policy "miembros ven su hogar" on public.households
  for select using (id in (select public.my_household_ids()));
create policy "miembros editan su hogar" on public.households
  for update using (id in (select public.my_household_ids()));

create policy "miembros ven a su pareja" on public.members
  for select using (household_id in (select public.my_household_ids()));
create policy "miembros editan miembros del hogar" on public.members
  for update using (household_id in (select public.my_household_ids()))
  with check (household_id in (select public.my_household_ids()));

-- Mismo patrón para el resto de tablas del hogar
do $$
declare t text;
begin
  foreach t in array array['accounts', 'categories', 'budgets', 'transactions', 'rules'] loop
    execute format(
      'create policy "hogar: todo" on public.%I for all
         using (household_id in (select public.my_household_ids()))
         with check (household_id in (select public.my_household_ids()))', t);
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- Alta del hogar y vinculación de la pareja
-- ---------------------------------------------------------------------------

-- Cuando la pareja entra por primera vez con su correo, queda vinculada.
create function public.claim_membership() returns uuid
  language plpgsql security definer set search_path = public as $$
declare mid uuid;
begin
  update public.members
     set user_id = auth.uid()
   where user_id is null
     and lower(email) = lower(auth.jwt() ->> 'email')
  returning id into mid;
  return mid;
end $$;

-- Categorías y presupuesto iniciales (tomados del Excel "Presupuesto mensual pareja").
create function public.seed_household_defaults(hid uuid) returns void
  language plpgsql security definer set search_path = public as $$
declare
  r record;
  cid uuid;
begin
  for r in
    select * from (values
      -- nombre, ámbito, grupo, modo, monto, %resto, alias, orden
      ('Servicios públicos',            'compartida', 'necesidades', 'fijo',  300000,  0,   array['servicios','luz','agua','gas','epm'], 1),
      ('Internet y celular',            'compartida', 'necesidades', 'fijo',  180000,  0,   array['internet','celular','claro','tigo','movistar'], 2),
      ('Mercado',                       'compartida', 'necesidades', 'fijo',  1500000, 0,   array['d1','ara','exito','carulla','pricesmart','supermercado'], 3),
      ('Licor y chasers',               'compartida', 'necesidades', 'fijo',  250000,  0,   array['licor','licores','trago','cerveza'], 4),
      ('Transporte / gasolina',         'compartida', 'necesidades', 'fijo',  400000,  0,   array['gasolina','uber','taxi','didi','parqueadero','peaje'], 5),
      ('Empleada de servicio',          'compartida', 'necesidades', 'fijo',  400000,  0,   array['empleada'], 6),
      ('Aseo de casa',                  'compartida', 'necesidades', 'fijo',  150000,  0,   array['aseo','limpieza'], 7),
      ('Salidas',                       'ambas',      'deseos',      'fijo',  1500000, 0,   array['restaurante','comida','rappi','cine','bar'], 8),
      ('Suscripciones',                 'ambas',      'deseos',      'fijo',  40000,   0,   array['netflix','spotify','suscripcion'], 9),
      ('Cuidado personal',              'ambas',      'deseos',      'fijo',  250000,  0,   array['peluqueria','spa','farmacia'], 10),
      ('Imprevistos',                   'ambas',      'deseos',      'fijo',  200000,  0,   array['imprevisto'], 11),
      ('Viajes',                        'ambas',      'deseos',      'fijo',  1000000, 0,   array['viaje','hotel','vuelo','tiquete'], 12),
      ('Ahorro / inversión de pareja',  'compartida', 'ahorro',      'resto', 0,       0.5, array['ahorro','inversion'], 13),
      ('Ahorro / inversión individual', 'compartida', 'ahorro',      'resto', 0,       0.5, array[]::text[], 14),
      -- Categorías personales (sin presupuesto inicial; cada uno define el suyo)
      ('Ropa y accesorios',             'personal',   'deseos',      null,    0,       0,   array['ropa','zapatos'], 20),
      ('Salud',                         'personal',   'necesidades', null,    0,       0,   array['medico','eps','droguería'], 21),
      ('Educación',                     'personal',   'necesidades', null,    0,       0,   array['curso','universidad','especializacion'], 22),
      ('Regalos',                       'personal',   'deseos',      null,    0,       0,   array['regalo'], 23),
      ('Otros personales',              'personal',   'deseos',      null,    0,       0,   array[]::text[], 24)
    ) as v(name, scope, grp, mode, amount, share, aliases, ord)
  loop
    insert into public.categories (household_id, name, scope, budget_group, aliases, sort_order)
    values (hid, r.name, r.scope::category_scope, r.grp::budget_group, r.aliases, r.ord)
    returning id into cid;
    if r.mode is not null then
      insert into public.budgets (household_id, category_id, member_id, mode, amount, remainder_share)
      values (hid, cid, null, r.mode::budget_mode, r.amount, r.share);
    end if;
  end loop;
end $$;

-- El primero en entrar crea el hogar e invita a su pareja por correo.
create function public.create_household(
  household_name     text,
  my_name            text,
  my_income          bigint,
  partner_name       text,
  partner_email      text,
  partner_income     bigint,
  partner_deductions bigint default 0
) returns uuid
  language plpgsql security definer set search_path = public as $$
declare
  hid uuid;
  me uuid;
  partner uuid;
begin
  if auth.uid() is null then raise exception 'No autenticado'; end if;
  if exists (select 1 from public.members where user_id = auth.uid()) then
    raise exception 'Ya perteneces a un hogar';
  end if;

  insert into public.households (name) values (coalesce(nullif(household_name, ''), 'Nuestro hogar'))
  returning id into hid;

  insert into public.members (household_id, user_id, email, display_name, monthly_income)
  values (hid, auth.uid(), auth.jwt() ->> 'email', my_name, my_income)
  returning id into me;

  insert into public.members (household_id, email, display_name, monthly_income, income_deductions)
  values (hid, lower(partner_email), partner_name, partner_income, partner_deductions)
  returning id into partner;

  -- Efectivo para cada uno; las cuentas bancarias se agregan en Ajustes.
  insert into public.accounts (household_id, owner_member_id, name, type)
  values (hid, me, 'Efectivo ' || my_name, 'efectivo'),
         (hid, partner, 'Efectivo ' || partner_name, 'efectivo');

  perform public.seed_household_defaults(hid);
  return hid;
end $$;

revoke execute on function public.seed_household_defaults(uuid) from public, anon, authenticated;
grant execute on function public.create_household(text, text, bigint, text, text, bigint, bigint) to authenticated;
grant execute on function public.claim_membership() to authenticated;

-- ============================================================
-- 20261025000002_subcategorias.sql
-- ============================================================

-- Subcategorías (un nivel) y categorías de ingreso.
-- El presupuesto se define en la categoría padre; lo gastado en sus
-- subcategorías suma al padre.

alter table public.categories
  add column parent_id uuid references public.categories(id) on delete cascade,
  add column is_income boolean not null default false,
  alter column budget_group drop not null;

alter table public.categories
  add constraint expense_has_group check (is_income or budget_group is not null);

create index on public.categories (parent_id);

-- Solo un nivel: una subcategoría no puede tener hijas.
create function public.check_category_depth() returns trigger language plpgsql as $$
begin
  if new.parent_id is not null and exists (
    select 1 from public.categories where id = new.parent_id and parent_id is not null
  ) then
    raise exception 'Solo se permite un nivel de subcategorías';
  end if;
  return new;
end $$;
create trigger categories_depth before insert or update of parent_id on public.categories
  for each row execute function public.check_category_depth();

-- Los presupuestos van solo en categorías principales de gasto.
create function public.check_budget_category() returns trigger language plpgsql as $$
begin
  if exists (
    select 1 from public.categories where id = new.category_id and (parent_id is not null or is_income)
  ) then
    raise exception 'El presupuesto se define en la categoría principal';
  end if;
  return new;
end $$;
create trigger budgets_category before insert or update of category_id on public.budgets
  for each row execute function public.check_budget_category();

-- Subcategorías iniciales (de la app que usaban antes) e Ingresos.
create function public.seed_subcategories(hid uuid) returns void
  language plpgsql security definer set search_path = public as $$
declare
  r record;
  pid uuid;
  income_id uuid;
begin
  for r in
    select * from (values
      -- padre, subcategoría, alias, orden
      ('Mercado',                      'Alimentos',               array['d1','ara','exito','carulla','pricesmart','olimpica','jumbo'], 1),
      ('Mercado',                      'Caramelos',               array['dulces','caramelos','percimon'], 2),
      ('Mercado',                      'Café',                    array['cafe','juan valdez','tostao'], 3),
      ('Licor y chasers',              'Bebidas',                 array['bebidas','licor','licores','cerveza','trago'], 1),
      ('Servicios públicos',           'Agua',                    array['agua','acueducto'], 1),
      ('Servicios públicos',           'Electricidad',            array['luz','energia','electricidad','epm'], 2),
      ('Internet y celular',           'Internet',                array['internet','fibra'], 1),
      ('Internet y celular',           'TV',                      array['tv','television','directv'], 2),
      ('Internet y celular',           'Teléfono',                array['celular','telefono','plan','claro','tigo','movistar'], 3),
      ('Transporte / gasolina',        'Gasolina',                array['gasolina','combustible','terpel','primax','texaco'], 1),
      ('Transporte / gasolina',        'Parking',                 array['parqueadero','parking','peaje'], 2),
      ('Transporte / gasolina',        'Uber',                    array['uber','didi','taxi','cabify','indrive'], 3),
      ('Transporte / gasolina',        'Reparar',                 array['taller','mecanico','reparacion','llantas'], 4),
      ('Transporte / gasolina',        'Seguros de coche',        array['soat','seguro'], 5),
      ('Salidas',                      'Cine',                    array['cine','cinecolombia','procinal','cinemark'], 1),
      ('Salidas',                      'Restaurante',             array['restaurante','almuerzo','cena'], 2),
      ('Salidas',                      'Rumba',                   array['rumba','discoteca','bar'], 3),
      ('Salidas',                      'Comida',                  array['comida','rappi','domicilio','hamburguesa'], 4),
      ('Ahorro / inversión de pareja', 'Ahorros para emergencias', array['emergencia','emergencias'], 1),
      ('Ahorro / inversión de pareja', 'Ahorros para vacaciones',  array['vacaciones'], 2),
      ('Ahorro / inversión de pareja', 'Inversiones',              array['inversion','acciones','fondo','cdt'], 3)
    ) as v(parent, name, aliases, ord)
  loop
    select id into pid from public.categories where household_id = hid and name = r.parent and parent_id is null;
    if pid is null then continue; end if;
    insert into public.categories (household_id, parent_id, name, scope, budget_group, aliases, sort_order)
    select hid, pid, r.name, c.scope, c.budget_group, r.aliases, c.sort_order * 100 + r.ord
      from public.categories c where c.id = pid
    on conflict (household_id, name) do nothing;
  end loop;

  -- Los alias quedan en la subcategoría para que el dictado elija la más específica.
  update public.categories p set aliases = '{}'
   where p.household_id = hid and p.parent_id is null
     and exists (select 1 from public.categories s where s.parent_id = p.id);

  insert into public.categories (household_id, name, scope, budget_group, is_income, sort_order)
  values (hid, 'Ingresos', 'ambas', null, true, 900)
  on conflict (household_id, name) do nothing
  returning id into income_id;
  if income_id is not null then
    insert into public.categories (household_id, parent_id, name, scope, budget_group, is_income, aliases, sort_order)
    values (hid, income_id, 'Salario', 'ambas', null, true, array['salario','nomina','sueldo','pago proveedor'], 901),
           (hid, income_id, 'Prestaciones', 'ambas', null, true, array['prima','cesantias','vacaciones pagas'], 902)
    on conflict (household_id, name) do nothing;
  end if;
end $$;

revoke execute on function public.seed_subcategories(uuid) from public, anon, authenticated;

-- Los hogares nuevos reciben categorías y subcategorías.
create or replace function public.seed_household_defaults_v2(hid uuid) returns void
  language plpgsql security definer set search_path = public as $$
begin
  perform public.seed_household_defaults(hid);
  perform public.seed_subcategories(hid);
end $$;
revoke execute on function public.seed_household_defaults_v2(uuid) from public, anon, authenticated;

create or replace function public.create_household(
  household_name     text,
  my_name            text,
  my_income          bigint,
  partner_name       text,
  partner_email      text,
  partner_income     bigint,
  partner_deductions bigint default 0
) returns uuid
  language plpgsql security definer set search_path = public as $$
declare
  hid uuid;
  me uuid;
  partner uuid;
begin
  if auth.uid() is null then raise exception 'No autenticado'; end if;
  if exists (select 1 from public.members where user_id = auth.uid()) then
    raise exception 'Ya perteneces a un hogar';
  end if;

  insert into public.households (name) values (coalesce(nullif(household_name, ''), 'Nuestro hogar'))
  returning id into hid;

  insert into public.members (household_id, user_id, email, display_name, monthly_income)
  values (hid, auth.uid(), auth.jwt() ->> 'email', my_name, my_income)
  returning id into me;

  insert into public.members (household_id, email, display_name, monthly_income, income_deductions)
  values (hid, lower(partner_email), partner_name, partner_income, partner_deductions)
  returning id into partner;

  insert into public.accounts (household_id, owner_member_id, name, type)
  values (hid, me, 'Efectivo ' || my_name, 'efectivo'),
         (hid, partner, 'Efectivo ' || partner_name, 'efectivo');

  perform public.seed_household_defaults_v2(hid);
  return hid;
end $$;

-- Hogares que ya existían
select public.seed_subcategories(id) from public.households;

-- ============================================================
-- 20261025000003_recurrentes.sql
-- ============================================================

-- Transacciones recurrentes programadas.
-- La app genera las ocurrencias vencidas cada vez que alguien la abre; la llave
-- de deduplicación 'rec:<id>:<fecha>' evita duplicados aunque los dos la abran a la vez.

alter type public.tx_source add value if not exists 'recurrente';

-- Restricción única normal (los NULL no chocan entre sí) para poder usar upsert desde la app.
drop index if exists public.transactions_dedupe;
alter table public.transactions
  add constraint transactions_dedupe unique (household_id, dedupe_hash);

create table public.recurring_transactions (
  id                 uuid primary key default gen_random_uuid(),
  household_id       uuid not null references public.households(id) on delete cascade,
  name               text not null,                -- se usa como comercio/descripción
  amount             bigint not null check (amount > 0),
  kind               public.tx_kind not null default 'gasto' check (kind in ('gasto', 'ingreso')),
  scope              public.tx_scope,
  category_id        uuid references public.categories(id) on delete set null,
  account_id         uuid references public.accounts(id) on delete set null,
  paid_by_member_id  uuid not null references public.members(id) on delete cascade,
  -- semanal | cada_2_semanas | quincenal (15 y último día) | mensual | bimestral | trimestral | anual
  frequency          text not null check (frequency in ('semanal','cada_2_semanas','quincenal','mensual','bimestral','trimestral','anual')),
  start_date         date not null,
  end_date           date,
  next_date          date not null,                -- próxima ocurrencia por generar
  -- true: entra como identificado (si tiene ámbito y categoría); false: entra a Pendientes
  auto_identify      boolean not null default true,
  is_active          boolean not null default true,
  created_by         uuid references auth.users(id) default auth.uid(),
  created_at         timestamptz not null default now(),
  check (end_date is null or end_date >= start_date)
);
create index on public.recurring_transactions (household_id, is_active, next_date);

alter table public.transactions
  add column recurring_id uuid references public.recurring_transactions(id) on delete set null;

alter table public.recurring_transactions enable row level security;
create policy "hogar: todo" on public.recurring_transactions for all
  using (household_id in (select public.my_household_ids()))
  with check (household_id in (select public.my_household_ids()));

-- ============================================================
-- 20261025000004_ingesta_correo.sql
-- ============================================================

-- Fase 2: ingesta automática de alertas por correo.

-- Las compras con débito traen los 4 dígitos de la TARJETA (T.Deb *1234) y las
-- transferencias los de la CUENTA (*5678). Una cuenta puede tener ambos.
alter table public.accounts
  add column card_last4 char(4) check (card_last4 ~ '^[0-9]{4}$');

-- Últimos 4 que trajo la alerta, para enlazar la cuenta cuando la registren después.
alter table public.transactions
  add column account_last4 char(4);
create index on public.transactions (household_id, account_last4) where account_id is null;

-- Regla automática (se clasifica sola) o solo sugerencia.
alter table public.rules
  add column auto_apply boolean not null default true;

-- Bitácora de cada alerta recibida: evita reprocesar el mismo correo, sirve de
-- límite de solicitudes y deja ver qué formatos no se entendieron.
create table public.ingest_log (
  id              uuid primary key default gen_random_uuid(),
  household_id    uuid not null references public.households(id) on delete cascade,
  member_id       uuid not null references public.members(id) on delete cascade,
  source          public.tx_source not null default 'email',
  message_id      text not null,
  status          text not null default 'recibido'
                  check (status in ('recibido','creado','duplicado','no_transaccional','formato_desconocido','remitente_no_permitido','error')),
  text            text,          -- frase de la alerta, con datos sensibles enmascarados
  transaction_id  uuid references public.transactions(id) on delete set null,
  created_at      timestamptz not null default now(),
  unique (member_id, message_id)
);
create index on public.ingest_log (member_id, created_at desc);
create index on public.ingest_log (household_id, created_at desc);

-- Solo lectura para el hogar; escribe únicamente el webhook (service role).
alter table public.ingest_log enable row level security;
create policy "hogar: leer bitácora" on public.ingest_log
  for select using (household_id in (select public.my_household_ids()));

-- ============================================================
-- 20261025000005_pin.sql
-- ============================================================

-- Entrada con correo + PIN de 4 dígitos.
-- El PIN no se guarda: el servidor lo convierte en una contraseña larga (HMAC con
-- un secreto del servidor) y esa es la que conoce Supabase Auth.

-- Para saber si cada uno ya creó su PIN (y mostrarle el aviso si no).
alter table public.members
  add column pin_set_at timestamptz;

-- Intentos fallidos por correo, para bloquear ataques de fuerza bruta.
-- Solo la usa el servidor (service role): RLS activo y sin políticas.
create table public.login_attempts (
  email         text primary key,
  failures      int not null default 0,
  lockouts      int not null default 0,
  locked_until  timestamptz,
  updated_at    timestamptz not null default now()
);
alter table public.login_attempts enable row level security;

-- ============================================================
-- 20261025000006_bolsillos.sql
-- ============================================================

-- Bolsillos: plata apartada para un fin (viaje, imprevistos…).
-- El saldo es: saldo inicial + aportes (manuales o sobrante del mes) − retiros
-- − gastos marcados como "pagado desde este bolsillo".

create table public.pockets (
  id               uuid primary key default gen_random_uuid(),
  household_id     uuid not null references public.households(id) on delete cascade,
  name             text not null,
  -- null = compartido (de los dos); con valor = personal de ese miembro
  owner_member_id  uuid references public.members(id) on delete cascade,
  target_amount    bigint check (target_amount is null or target_amount > 0),  -- meta opcional
  opening_balance  bigint not null default 0,
  is_active        boolean not null default true,
  sort_order       int not null default 0,
  created_at       timestamptz not null default now(),
  unique (household_id, name)
);

create table public.pocket_movements (
  id            uuid primary key default gen_random_uuid(),
  household_id  uuid not null references public.households(id) on delete cascade,
  pocket_id     uuid not null references public.pockets(id) on delete cascade,
  occurred_on   date not null,
  -- aporte / sobrante: suma ; retiro: resta (amount siempre positivo)
  kind          text not null check (kind in ('aporte', 'sobrante', 'retiro')),
  amount        bigint not null check (amount > 0),
  month         text check (month ~ '^\d{4}-\d{2}$'),  -- mes del sobrante
  note          text,
  created_by    uuid references auth.users(id) default auth.uid(),
  created_at    timestamptz not null default now()
);
create index on public.pocket_movements (pocket_id, occurred_on);

-- Gasto pagado desde un bolsillo: no cuenta en el presupuesto del mes.
alter table public.transactions
  add column pocket_id uuid references public.pockets(id) on delete set null;
create index on public.transactions (pocket_id) where pocket_id is not null;

alter table public.pockets          enable row level security;
alter table public.pocket_movements enable row level security;

create policy "hogar: todo" on public.pockets for all
  using (household_id in (select public.my_household_ids()))
  with check (household_id in (select public.my_household_ids()));
create policy "hogar: todo" on public.pocket_movements for all
  using (household_id in (select public.my_household_ids()))
  with check (household_id in (select public.my_household_ids()));

-- ============================================================
-- 20261025000007_mes_presupuesto.sql
-- ============================================================

-- Mes del presupuesto de cada movimiento.
-- Por defecto es el mes de su fecha; se puede mover a otro mes (budget_month)
-- sin cambiar la fecha real (que se usa para conciliar con el banco).

alter table public.transactions
  add column budget_month text check (budget_month ~ '^\d{4}-(0[1-9]|1[0-2])$');

-- Mes efectivo, calculado: budget_month si lo pusieron, si no el de occurred_on.
alter table public.transactions
  add column month text generated always as (
    coalesce(
      budget_month,
      extract(year from occurred_on)::int::text || '-' || lpad(extract(month from occurred_on)::int::text, 2, '0')
    )
  ) stored;

create index on public.transactions (household_id, month);

-- Primer mes en que el hogar usa la app (antes no se ofrecen sobrantes ni presupuesto).
alter table public.households
  add column start_month text check (start_month ~ '^\d{4}-(0[1-9]|1[0-2])$');

-- ============================================================
-- 20261025000008_categorias_definitivas.sql
-- ============================================================

-- Categorías definitivas: exactamente las de la app que usaban antes.
-- El presupuesto se define en la categoría principal; las subcategorías son solo detalle.
--
--   Comida y bebida : Alimentos, Bebidas, Café, Caramelos, Comida
--   Gastos de casa  : Agua, Electricidad, Internet, TV, Teléfono
--   Ingresos        : Prestaciones, Salario
--   Salidas         : Cine, Restaurante v2, Rumba
--   Ahorros         : Ahorros para emergencias, Ahorros para vacaciones, Inversiones
--   Transporte      : Combustible, Gasolina, Parking, Reparar, Seguros de coche, Uber
--
-- Para hogares existentes: las categorías anteriores que tienen equivalente se pasan a
-- la nueva; las que no, se eliminan y sus movimientos vuelven a Pendientes sin categoría.

create or replace function public.seed_categories_v3(hid uuid, reset_budgets boolean default true) returns void
  language plpgsql security definer set search_path = public as $$
declare
  r record;
  pid uuid;
  pgroup budget_group;
  pincome boolean;
  pord int;
  target uuid;
begin
  -- 1) Categorías principales
  for r in
    select * from (values
      ('Comida y bebida', 'necesidades', false, 1),
      ('Gastos de casa',  'necesidades', false, 2),
      ('Ingresos',        null,          true,  3),
      ('Salidas',         'deseos',      false, 4),
      ('Ahorros',         'ahorro',      false, 5),
      ('Transporte',      'necesidades', false, 6)
    ) as v(name, grp, income, ord)
  loop
    insert into categories (household_id, name, scope, budget_group, is_income, sort_order, parent_id, is_active, aliases)
    values (hid, r.name, 'ambas', r.grp::budget_group, r.income, r.ord, null, true, '{}')
    on conflict (household_id, name) do update
      set parent_id = null, scope = 'ambas', budget_group = excluded.budget_group,
          is_income = excluded.is_income, sort_order = excluded.sort_order, is_active = true, aliases = '{}';
  end loop;

  -- "Restaurante" de la versión anterior pasa a llamarse como en la imagen
  update categories set name = 'Restaurante v2'
   where household_id = hid and name = 'Restaurante'
     and not exists (select 1 from categories where household_id = hid and name = 'Restaurante v2');

  -- 2) Subcategorías (heredan ámbito, grupo y tipo de su principal)
  for r in
    select * from (values
      ('Comida y bebida', 'Alimentos',               array['d1','ara','exito','carulla','pricesmart','olimpica','jumbo','mercado','supermercado'], 1),
      ('Comida y bebida', 'Bebidas',                 array['bebidas','licor','licores','cerveza','trago'], 2),
      ('Comida y bebida', 'Café',                    array['cafe','juan valdez','tostao'], 3),
      ('Comida y bebida', 'Caramelos',               array['dulces','caramelos','percimon'], 4),
      ('Comida y bebida', 'Comida',                  array['comida','domicilio','rappi'], 5),
      ('Gastos de casa',  'Agua',                    array['agua','acueducto'], 1),
      ('Gastos de casa',  'Electricidad',            array['luz','energia','electricidad','epm'], 2),
      ('Gastos de casa',  'Internet',                array['internet','fibra'], 3),
      ('Gastos de casa',  'TV',                      array['tv','television','directv'], 4),
      ('Gastos de casa',  'Teléfono',                array['celular','telefono','plan','claro','tigo','movistar'], 5),
      ('Ingresos',        'Prestaciones',            array['prima','cesantias'], 1),
      ('Ingresos',        'Salario',                 array['salario','nomina','sueldo','pago proveedor'], 2),
      ('Salidas',         'Cine',                    array['cine','cinecolombia','procinal','cinemark'], 1),
      ('Salidas',         'Restaurante v2',          array['restaurante','almuerzo','cena'], 2),
      ('Salidas',         'Rumba',                   array['rumba','discoteca','bar'], 3),
      ('Ahorros',         'Ahorros para emergencias', array['emergencia','emergencias'], 1),
      ('Ahorros',         'Ahorros para vacaciones', array['vacaciones'], 2),
      ('Ahorros',         'Inversiones',             array['inversion','acciones','fondo','cdt'], 3),
      ('Transporte',      'Combustible',             array['combustible','acpm'], 1),
      ('Transporte',      'Gasolina',                array['gasolina','terpel','primax','texaco'], 2),
      ('Transporte',      'Parking',                 array['parqueadero','parking','peaje'], 3),
      ('Transporte',      'Reparar',                 array['taller','mecanico','reparacion','llantas'], 4),
      ('Transporte',      'Seguros de coche',        array['soat','seguro'], 5),
      ('Transporte',      'Uber',                    array['uber','didi','taxi','cabify','indrive'], 6)
    ) as v(parent, name, aliases, ord)
  loop
    select id, budget_group, is_income, sort_order into pid, pgroup, pincome, pord
      from categories where household_id = hid and name = r.parent and parent_id is null;
    insert into categories (household_id, parent_id, name, scope, budget_group, is_income, aliases, sort_order, is_active)
    values (hid, pid, r.name, 'ambas', pgroup, pincome, r.aliases, pord * 100 + r.ord, true)
    on conflict (household_id, name) do update
      set parent_id = pid, scope = 'ambas', budget_group = pgroup, is_income = pincome,
          aliases = excluded.aliases, sort_order = excluded.sort_order, is_active = true;
  end loop;

  -- 3) Categorías anteriores con equivalente: pasar sus movimientos, reglas y recurrentes
  for r in
    select * from (values
      ('Mercado', 'Comida y bebida'),
      ('Licor y chasers', 'Bebidas'),
      ('Servicios públicos', 'Gastos de casa'),
      ('Internet y celular', 'Gastos de casa'),
      ('Transporte / gasolina', 'Transporte'),
      ('Ahorro / inversión de pareja', 'Ahorros'),
      ('Ahorro / inversión individual', 'Ahorros')
    ) as v(old_name, new_name)
  loop
    select id into target from categories where household_id = hid and name = r.new_name;
    update transactions set category_id = target
     where category_id in (select id from categories where household_id = hid and name = r.old_name);
    update recurring_transactions set category_id = target
     where category_id in (select id from categories where household_id = hid and name = r.old_name);
    update rules set category_id = target
     where category_id in (select id from categories where household_id = hid and name = r.old_name)
       and not exists (select 1 from rules r2 where r2.household_id = hid and r2.category_id = target and r2.pattern = rules.pattern);
  end loop;

  -- 4) Las demás categorías anteriores no existen en la lista: sus movimientos vuelven a
  --    Pendientes sin categoría (y sin regla/recurrente que apunte a ellas).
  create temp table if not exists _final_cats (name text primary key) on commit drop;
  delete from _final_cats;
  insert into _final_cats values
    ('Comida y bebida'),('Alimentos'),('Bebidas'),('Café'),('Caramelos'),('Comida'),
    ('Gastos de casa'),('Agua'),('Electricidad'),('Internet'),('TV'),('Teléfono'),
    ('Ingresos'),('Prestaciones'),('Salario'),
    ('Salidas'),('Cine'),('Restaurante v2'),('Rumba'),
    ('Ahorros'),('Ahorros para emergencias'),('Ahorros para vacaciones'),('Inversiones'),
    ('Transporte'),('Combustible'),('Gasolina'),('Parking'),('Reparar'),('Seguros de coche'),('Uber');

  update transactions t
     set category_id = null,
         status = case when t.status = 'identificado' and t.kind in ('gasto', 'ingreso') then 'pendiente'::tx_status else t.status end
   where t.household_id = hid
     and t.category_id in (select id from categories c where c.household_id = hid and c.name not in (select name from _final_cats));

  -- Primero las subcategorías y luego las principales (las hijas se borran en cascada igual)
  delete from categories c
   where c.household_id = hid and c.name not in (select name from _final_cats);

  -- 5) Presupuesto inicial a nivel de categoría (editable en Ajustes → Presupuesto)
  if reset_budgets then
    delete from budgets where household_id = hid and member_id is null;
    insert into budgets (household_id, category_id, member_id, mode, amount, remainder_share)
    select hid, c.id, null, v.mode::budget_mode, v.amount, v.share
      from (values
        ('Comida y bebida', 'fijo',  1750000, 0),
        ('Gastos de casa',  'fijo',  480000,  0),
        ('Salidas',         'fijo',  1500000, 0),
        ('Transporte',      'fijo',  400000,  0),
        ('Ahorros',         'resto', 0,       1)
      ) as v(name, mode, amount, share)
      join categories c on c.household_id = hid and c.name = v.name and c.parent_id is null;
  end if;
end $$;

revoke execute on function public.seed_categories_v3(uuid, boolean) from public, anon, authenticated;

-- Los hogares nuevos reciben estas categorías
create or replace function public.seed_household_defaults_v2(hid uuid) returns void
  language plpgsql security definer set search_path = public as $$
begin
  perform public.seed_categories_v3(hid, true);
end $$;

-- Hogares existentes
select public.seed_categories_v3(id, true) from public.households;

-- ============================================================
-- 20261025000009_ajuste_categorias.sql
-- ============================================================

-- Ajuste de categorías:
--   * "Comida y bebida" pasa a llamarse "Mercado" (mismo grupo: conserva presupuesto y movimientos).
--   * "Ahorros para emergencias" pasa a "Ahorros para imprevistos".
--   * Transporte queda con Combustible, Uber y Gastos de carro. Gasolina → Combustible;
--     Parking, Reparar y Seguros de coche → Gastos de carro.
-- La categoría es opcional: se puede clasificar directo en el grupo (eso no requiere cambios aquí).

create or replace function public.seed_categories_v3(hid uuid, reset_budgets boolean default true) returns void
  language plpgsql security definer set search_path = public as $$
declare
  r record;
  pid uuid;
  pgroup budget_group;
  pincome boolean;
  pord int;
  target uuid;
begin
  -- 1) Categorías principales
  for r in
    select * from (values
      ('Mercado',         'necesidades', false, 1),
      ('Gastos de casa',  'necesidades', false, 2),
      ('Ingresos',        null,          true,  3),
      ('Salidas',         'deseos',      false, 4),
      ('Ahorros',         'ahorro',      false, 5),
      ('Transporte',      'necesidades', false, 6)
    ) as v(name, grp, income, ord)
  loop
    insert into categories (household_id, name, scope, budget_group, is_income, sort_order, parent_id, is_active, aliases)
    values (hid, r.name, 'ambas', r.grp::budget_group, r.income, r.ord, null, true, '{}')
    on conflict (household_id, name) do update
      set parent_id = null, scope = 'ambas', budget_group = excluded.budget_group,
          is_income = excluded.is_income, sort_order = excluded.sort_order, is_active = true, aliases = '{}';
  end loop;

  -- "Restaurante" de la versión anterior pasa a llamarse como en la imagen
  update categories set name = 'Restaurante v2'
   where household_id = hid and name = 'Restaurante'
     and not exists (select 1 from categories where household_id = hid and name = 'Restaurante v2');

  -- 2) Subcategorías (heredan ámbito, grupo y tipo de su principal)
  for r in
    select * from (values
      ('Mercado',         'Alimentos',               array['d1','ara','exito','carulla','pricesmart','olimpica','jumbo','mercado','supermercado'], 1),
      ('Mercado',         'Bebidas',                 array['bebidas','licor','licores','cerveza','trago'], 2),
      ('Mercado',         'Café',                    array['cafe','juan valdez','tostao'], 3),
      ('Mercado',         'Caramelos',               array['dulces','caramelos','percimon'], 4),
      ('Mercado',         'Comida',                  array['comida','domicilio','rappi'], 5),
      ('Gastos de casa',  'Agua',                    array['agua','acueducto'], 1),
      ('Gastos de casa',  'Electricidad',            array['luz','energia','electricidad','epm'], 2),
      ('Gastos de casa',  'Internet',                array['internet','fibra'], 3),
      ('Gastos de casa',  'TV',                      array['tv','television','directv'], 4),
      ('Gastos de casa',  'Teléfono',                array['celular','telefono','plan','claro','tigo','movistar'], 5),
      ('Ingresos',        'Prestaciones',            array['prima','cesantias'], 1),
      ('Ingresos',        'Salario',                 array['salario','nomina','sueldo','pago proveedor'], 2),
      ('Salidas',         'Cine',                    array['cine','cinecolombia','procinal','cinemark'], 1),
      ('Salidas',         'Restaurante v2',          array['restaurante','almuerzo','cena'], 2),
      ('Salidas',         'Rumba',                   array['rumba','discoteca','bar'], 3),
      ('Ahorros',         'Ahorros para imprevistos', array['imprevisto','imprevistos','emergencia','emergencias'], 1),
      ('Ahorros',         'Ahorros para vacaciones', array['vacaciones'], 2),
      ('Ahorros',         'Inversiones',             array['inversion','acciones','fondo','cdt'], 3),
      ('Transporte',      'Combustible',             array['combustible','gasolina','acpm','terpel','primax','texaco'], 1),
      ('Transporte',      'Uber',                    array['uber','didi','taxi','cabify','indrive'], 2),
      ('Transporte',      'Gastos de carro',         array['parqueadero','parking','peaje','taller','mecanico','reparacion','llantas','soat','seguro','lavado'], 3)
    ) as v(parent, name, aliases, ord)
  loop
    select id, budget_group, is_income, sort_order into pid, pgroup, pincome, pord
      from categories where household_id = hid and name = r.parent and parent_id is null;
    insert into categories (household_id, parent_id, name, scope, budget_group, is_income, aliases, sort_order, is_active)
    values (hid, pid, r.name, 'ambas', pgroup, pincome, r.aliases, pord * 100 + r.ord, true)
    on conflict (household_id, name) do update
      set parent_id = pid, scope = 'ambas', budget_group = pgroup, is_income = pincome,
          aliases = excluded.aliases, sort_order = excluded.sort_order, is_active = true;
  end loop;

  -- 3) Categorías anteriores con equivalente: pasar sus movimientos, reglas y recurrentes
  for r in
    select * from (values
      ('Comida y bebida', 'Mercado'),
      ('Ahorros para emergencias', 'Ahorros para imprevistos'),
      ('Gasolina', 'Combustible'),
      ('Parking', 'Gastos de carro'),
      ('Reparar', 'Gastos de carro'),
      ('Seguros de coche', 'Gastos de carro'),
      ('Licor y chasers', 'Bebidas'),
      ('Servicios públicos', 'Gastos de casa'),
      ('Internet y celular', 'Gastos de casa'),
      ('Transporte / gasolina', 'Transporte'),
      ('Ahorro / inversión de pareja', 'Ahorros'),
      ('Ahorro / inversión individual', 'Ahorros')
    ) as v(old_name, new_name)
  loop
    select id into target from categories where household_id = hid and name = r.new_name;
    update transactions set category_id = target
     where category_id in (select id from categories where household_id = hid and name = r.old_name);
    update recurring_transactions set category_id = target
     where category_id in (select id from categories where household_id = hid and name = r.old_name);
    update rules set category_id = target
     where category_id in (select id from categories where household_id = hid and name = r.old_name)
       and not exists (select 1 from rules r2 where r2.household_id = hid and r2.category_id = target and r2.pattern = rules.pattern);
  end loop;

  -- 4) Las demás categorías anteriores no existen en la lista: sus movimientos vuelven a
  --    Pendientes sin categoría (y sin regla/recurrente que apunte a ellas).
  create temp table if not exists _final_cats (name text primary key) on commit drop;
  delete from _final_cats;
  insert into _final_cats values
    ('Mercado'),('Alimentos'),('Bebidas'),('Café'),('Caramelos'),('Comida'),
    ('Gastos de casa'),('Agua'),('Electricidad'),('Internet'),('TV'),('Teléfono'),
    ('Ingresos'),('Prestaciones'),('Salario'),
    ('Salidas'),('Cine'),('Restaurante v2'),('Rumba'),
    ('Ahorros'),('Ahorros para imprevistos'),('Ahorros para vacaciones'),('Inversiones'),
    ('Transporte'),('Combustible'),('Uber'),('Gastos de carro');

  update transactions t
     set category_id = null,
         status = case when t.status = 'identificado' and t.kind in ('gasto', 'ingreso') then 'pendiente'::tx_status else t.status end
   where t.household_id = hid
     and t.category_id in (select id from categories c where c.household_id = hid and c.name not in (select name from _final_cats));

  -- Primero las subcategorías y luego las principales (las hijas se borran en cascada igual)
  delete from categories c
   where c.household_id = hid and c.name not in (select name from _final_cats);

  -- 5) Presupuesto inicial a nivel de categoría (editable en Ajustes → Presupuesto)
  if reset_budgets then
    delete from budgets where household_id = hid and member_id is null;
    insert into budgets (household_id, category_id, member_id, mode, amount, remainder_share)
    select hid, c.id, null, v.mode::budget_mode, v.amount, v.share
      from (values
        ('Mercado',         'fijo',  1750000, 0),
        ('Gastos de casa',  'fijo',  480000,  0),
        ('Salidas',         'fijo',  1500000, 0),
        ('Transporte',      'fijo',  400000,  0),
        ('Ahorros',         'resto', 0,       1)
      ) as v(name, mode, amount, share)
      join categories c on c.household_id = hid and c.name = v.name and c.parent_id is null;
  end if;
end $$;

-- Renombrar primero (conserva ids, presupuestos y movimientos), luego ajustar la estructura
-- sin tocar los presupuestos que ya hayan editado.
update public.categories c set name = 'Mercado'
 where c.name = 'Comida y bebida' and c.parent_id is null
   and not exists (select 1 from public.categories x where x.household_id = c.household_id and x.name = 'Mercado');
update public.categories c set name = 'Ahorros para imprevistos'
 where c.name = 'Ahorros para emergencias'
   and not exists (select 1 from public.categories x where x.household_id = c.household_id and x.name = 'Ahorros para imprevistos');

select public.seed_categories_v3(id, false) from public.households;

-- ============================================================
-- 20261026000010_grupos_y_ahorro_a_bolsillos.sql
-- ============================================================

-- Grupos nuevos y ahorro dentro del presupuesto:
--   * Servicios (Agua, Luz, Internet, Gas, General) sale de Gastos de casa, con su presupuesto.
--   * Gastos de casa pasa a llamarse Aseo de casa.
--   * Bebidas alcohólicas, Empleada de servicio, Suscripciones y Cuidado personal son grupos.
--   * Ahorro, Fondo de imprevistos y Viaje son grupos del presupuesto (al final). Lo que les
--     sobre al cerrar el mes se pasa a su bolsillo (categories.pocket_id).
--   * Una categoría puede llamarse igual en grupos distintos ("Otros", "General").

-- 1) Nombre único por grupo (antes era único en todo el hogar)
alter table public.categories drop constraint if exists categories_household_id_name_key;
create unique index if not exists categories_name_per_group
  on public.categories (household_id, coalesce(parent_id, '00000000-0000-0000-0000-000000000000'::uuid), name);

-- 2) Grupo → bolsillo donde va su saldo a fin de mes; y de qué grupo vino cada sobrante
alter table public.categories add column if not exists pocket_id uuid references public.pockets(id) on delete set null;
alter table public.pocket_movements add column if not exists category_id uuid references public.categories(id) on delete set null;

-- 3) Crea o actualiza una categoría buscándola por (grupo, nombre)
create or replace function public.upsert_category(
  hid uuid, pid uuid, cname text, grp budget_group, income boolean, ord int, als text[]
) returns uuid language plpgsql security definer set search_path = public as $$
declare cid uuid;
begin
  select id into cid from categories
   where household_id = hid and parent_id is not distinct from pid and name = cname;
  if cid is null then
    insert into categories (household_id, parent_id, name, scope, budget_group, is_income, sort_order, aliases, is_active)
    values (hid, pid, cname, 'ambas', grp, income, ord, als, true)
    returning id into cid;
  else
    update categories
       set scope = 'ambas', budget_group = grp, is_income = income, sort_order = ord, aliases = als, is_active = true
     where id = cid;
  end if;
  return cid;
end $$;
revoke execute on function public.upsert_category(uuid, uuid, text, budget_group, boolean, int, text[]) from public, anon, authenticated;

-- 4) Montos del presupuesto compartido por grupo (crea o actualiza)
create or replace function public.apply_default_budgets(hid uuid) returns void
  language sql security definer set search_path = public as $$
  insert into budgets (household_id, category_id, member_id, mode, amount, remainder_share)
  select hid, c.id, null, v.mode::budget_mode, v.amount, v.share
    from (values
      ('Servicios',            'fijo',  480000,  0),
      ('Mercado',              'fijo',  1500000, 0),
      ('Bebidas alcohólicas',  'fijo',  250000,  0),
      ('Transporte',           'fijo',  400000,  0),
      ('Empleada de servicio', 'fijo',  400000,  0),
      ('Aseo de casa',         'fijo',  150000,  0),
      ('Salidas',              'fijo',  1500000, 0),
      ('Suscripciones',        'fijo',  40000,   0),
      ('Cuidado personal',     'fijo',  250000,  0),
      ('Fondo de imprevistos', 'fijo',  200000,  0),
      ('Viaje',                'fijo',  1000000, 0),
      ('Ahorro',               'resto', 0,       1)
    ) as v(name, mode, amount, share)
    join categories c on c.household_id = hid and c.name = v.name and c.parent_id is null
  on conflict (category_id, coalesce(member_id, '00000000-0000-0000-0000-000000000000'::uuid))
  do update set mode = excluded.mode, amount = excluded.amount, remainder_share = excluded.remainder_share;
$$;
revoke execute on function public.apply_default_budgets(uuid) from public, anon, authenticated;

-- 5) Lista definitiva de grupos y categorías
create or replace function public.seed_categories_v3(hid uuid, reset_budgets boolean default true) returns void
  language plpgsql security definer set search_path = public as $$
declare
  r record;
  g record;
  gid uuid;
  casa uuid;
  serv uuid;
  ahorro uuid;
  pk uuid;
begin
  -- a) Cambios de estructura que conservan ids (movimientos y presupuestos se quedan)
  update categories set name = 'Ahorro'
   where household_id = hid and parent_id is null and name = 'Ahorros'
     and not exists (select 1 from categories where household_id = hid and parent_id is null and name = 'Ahorro');
  update categories set parent_id = null, name = 'Fondo de imprevistos'
   where household_id = hid and parent_id is not null and name = 'Ahorros para imprevistos'
     and not exists (select 1 from categories where household_id = hid and parent_id is null and name = 'Fondo de imprevistos');
  update categories set parent_id = null, name = 'Viaje'
   where household_id = hid and parent_id is not null and name = 'Ahorros para vacaciones'
     and not exists (select 1 from categories where household_id = hid and parent_id is null and name = 'Viaje');

  select id into casa from categories where household_id = hid and parent_id is null and name = 'Gastos de casa';
  serv := upsert_category(hid, null, 'Servicios', 'necesidades', false, 2, '{}');
  if casa is not null then
    update categories set name = 'Luz' where parent_id = casa and name = 'Electricidad';
    update categories c set parent_id = serv
     where c.parent_id = casa and c.name in ('Agua', 'Luz', 'Internet')
       and not exists (select 1 from categories x where x.parent_id = serv and x.name = c.name);
    -- El presupuesto de Gastos de casa era el de servicios públicos: pasa a Servicios
    update budgets set category_id = serv
     where category_id = casa and member_id is null
       and not exists (select 1 from budgets b where b.category_id = serv and b.member_id is null);
    -- TV y Teléfono ya no van en la casa: TV → Suscripciones › Streaming, Teléfono → Servicios › General
    update categories set name = 'Aseo de casa'
     where id = casa
       and not exists (select 1 from categories where household_id = hid and parent_id is null and name = 'Aseo de casa');
  end if;

  -- b) Grupos (los de ahorro al final; Ingresos aparte)
  for g in
    select * from (values
      ('Mercado',              'necesidades', false, 1),
      ('Servicios',            'necesidades', false, 2),
      ('Aseo de casa',         'necesidades', false, 3),
      ('Transporte',           'necesidades', false, 4),
      ('Empleada de servicio', 'necesidades', false, 5),
      ('Bebidas alcohólicas',  'necesidades', false, 6),
      ('Salidas',              'deseos',      false, 7),
      ('Cuidado personal',     'deseos',      false, 8),
      ('Suscripciones',        'deseos',      false, 9),
      ('Ahorro',               'ahorro',      false, 20),
      ('Fondo de imprevistos', 'ahorro',      false, 21),
      ('Viaje',                'ahorro',      false, 22),
      ('Ingresos',             null,          true,  30)
    ) as v(name, grp, income, ord)
  loop
    perform upsert_category(hid, null, g.name, g.grp::budget_group, g.income, g.ord,
      case g.name
        when 'Empleada de servicio' then array['empleada','servicio domestico']
        when 'Aseo de casa' then array['aseo','limpieza','detergente','jabon loza','escoba']
        when 'Fondo de imprevistos' then array['imprevisto','imprevistos','emergencia']
        when 'Viaje' then array['viaje','vacaciones','hotel','tiquetes','vuelo']
        when 'Ahorro' then array['ahorro']
        else '{}'::text[] end);
  end loop;

  -- c) Categorías de cada grupo (heredan su tipo)
  for r in
    select * from (values
      ('Mercado',              'Alimentos',       array['d1','ara','exito','carulla','pricesmart','olimpica','jumbo','mercado','supermercado'], 1),
      ('Mercado',              'Bebidas',         array['gaseosa','jugo','bebidas'], 2),
      ('Mercado',              'Café',            array['cafe','juan valdez','tostao'], 3),
      ('Mercado',              'Caramelos',       array['dulces','caramelos','percimon'], 4),
      ('Mercado',              'Comida',          array['comida','domicilio','rappi'], 5),
      ('Servicios',            'Agua',            array['agua','acueducto'], 1),
      ('Servicios',            'Luz',             array['luz','energia','electricidad','epm'], 2),
      ('Servicios',            'Internet',        array['internet','fibra'], 3),
      ('Servicios',            'Gas',             array['gas','vanti'], 4),
      ('Servicios',            'General',         array['servicios','servicios publicos','celular','telefono','claro','tigo','movistar'], 5),
      ('Aseo de casa',         'General',         '{}'::text[], 1),
      ('Transporte',           'Combustible',     array['combustible','gasolina','acpm','terpel','primax','texaco'], 1),
      ('Transporte',           'Uber',            array['uber','didi','taxi','cabify','indrive'], 2),
      ('Transporte',           'Gastos de carro', array['parqueadero','parking','peaje','taller','mecanico','reparacion','llantas','soat','seguro','lavado'], 3),
      ('Empleada de servicio', 'General',         '{}'::text[], 1),
      ('Cuidado personal',     'Aseo personal',   array['shampoo','jabon','desodorante','aseo personal','farmacia'], 1),
      ('Cuidado personal',     'Skincare',        array['skincare','crema','bloqueador','dermatologo'], 2),
      ('Cuidado personal',     'Otros',           array['peluqueria','barberia','unas'], 3),
      ('Salidas',              'Cine',            array['cine','cinecolombia','procinal','cinemark'], 1),
      ('Salidas',              'Restaurante v2',  array['restaurante','almuerzo','cena'], 2),
      ('Salidas',              'Rumba',           array['rumba','discoteca','bar'], 3),
      ('Bebidas alcohólicas',  'Vino',            array['vino'], 1),
      ('Bebidas alcohólicas',  'Cerveza',         array['cerveza','pola'], 2),
      ('Bebidas alcohólicas',  'Tequila',         array['tequila'], 3),
      ('Bebidas alcohólicas',  'Whisky',          array['whisky','whisqui'], 4),
      ('Bebidas alcohólicas',  'Otros',           array['licor','licores','trago','ron','aguardiente','ginebra'], 5),
      ('Suscripciones',        'Streaming',       array['netflix','spotify','disney','hbo','max','prime video','youtube','tv','directv'], 1),
      ('Suscripciones',        'Almacenamiento',  array['icloud','google one','dropbox'], 2),
      ('Suscripciones',        'Otros',           array['suscripcion','chatgpt','claude'], 3),
      ('Ahorro',               'Inversiones',     array['inversion','acciones','fondo','cdt'], 1),
      ('Ingresos',             'Prestaciones',    array['prima','cesantias'], 1),
      ('Ingresos',             'Salario',         array['salario','nomina','sueldo','pago proveedor'], 2)
    ) as v(parent, name, aliases, ord)
  loop
    select id, budget_group, is_income, sort_order into g
      from categories where household_id = hid and parent_id is null and name = r.parent;
    perform upsert_category(hid, g.id, r.name, g.budget_group, g.is_income, g.sort_order * 100 + r.ord, r.aliases);
  end loop;

  -- c2) TV y Teléfono de la casa: sus movimientos pasan a Streaming y a Servicios › General
  update transactions set category_id = (select k.id from categories k join categories p on p.id = k.parent_id
                                          where p.household_id = hid and p.name = 'Suscripciones' and k.name = 'Streaming')
   where category_id in (select k.id from categories k join categories p on p.id = k.parent_id
                          where p.household_id = hid and p.name = 'Aseo de casa' and k.name = 'TV');
  update transactions set category_id = (select k.id from categories k join categories p on p.id = k.parent_id
                                          where p.household_id = hid and p.name = 'Servicios' and k.name = 'General')
   where category_id in (select k.id from categories k join categories p on p.id = k.parent_id
                          where p.household_id = hid and p.name = 'Aseo de casa' and k.name = 'Teléfono');

  -- d) Lo que no está en la lista: sus movimientos vuelven a Pendientes y se borra
  create temp table if not exists _final_cats (parent text, name text) on commit drop;
  delete from _final_cats;
  insert into _final_cats
  select null, name from (values ('Mercado'),('Servicios'),('Aseo de casa'),('Transporte'),('Empleada de servicio'),
    ('Cuidado personal'),('Salidas'),('Bebidas alcohólicas'),('Suscripciones'),('Ahorro'),('Fondo de imprevistos'),
    ('Viaje'),('Ingresos')) v(name)
  union all
  select p, n from (values
    ('Mercado','Alimentos'),('Mercado','Bebidas'),('Mercado','Café'),('Mercado','Caramelos'),('Mercado','Comida'),
    ('Servicios','Agua'),('Servicios','Luz'),('Servicios','Internet'),('Servicios','Gas'),('Servicios','General'),
    ('Aseo de casa','General'),
    ('Transporte','Combustible'),('Transporte','Uber'),('Transporte','Gastos de carro'),
    ('Empleada de servicio','General'),
    ('Cuidado personal','Aseo personal'),('Cuidado personal','Skincare'),('Cuidado personal','Otros'),
    ('Salidas','Cine'),('Salidas','Restaurante v2'),('Salidas','Rumba'),
    ('Bebidas alcohólicas','Vino'),('Bebidas alcohólicas','Cerveza'),('Bebidas alcohólicas','Tequila'),
    ('Bebidas alcohólicas','Whisky'),('Bebidas alcohólicas','Otros'),
    ('Suscripciones','Streaming'),('Suscripciones','Almacenamiento'),('Suscripciones','Otros'),
    ('Ahorro','Inversiones'),
    ('Ingresos','Prestaciones'),('Ingresos','Salario')) v(p, n);

  create temp table if not exists _drop_cats (id uuid primary key) on commit drop;
  delete from _drop_cats;
  insert into _drop_cats
  select c.id from categories c left join categories p on p.id = c.parent_id
   where c.household_id = hid
     and not exists (select 1 from _final_cats f where f.name = c.name and f.parent is not distinct from p.name);

  update transactions t
     set category_id = null,
         status = case when t.status = 'identificado' and t.kind in ('gasto', 'ingreso') then 'pendiente'::tx_status else t.status end
   where t.household_id = hid and t.category_id in (select id from _drop_cats);
  delete from categories where id in (select id from _drop_cats);

  -- e) Bolsillo de cada grupo de ahorro (compartido); se reutiliza uno que ya exista
  for r in
    select * from (values
      ('Ahorro',               array['Ahorro','Ahorros'], 1),
      ('Fondo de imprevistos', array['Fondo de imprevistos','Imprevistos'], 2),
      ('Viaje',                array['Viaje','Vacaciones'], 3)
    ) as v(grp, names, ord)
  loop
    select id into gid from categories where household_id = hid and parent_id is null and name = r.grp;
    if (select pocket_id from categories where id = gid) is null then
      select p.id into pk from pockets p
       where p.household_id = hid and p.owner_member_id is null and p.name = any (r.names)
       order by array_position(r.names, p.name) limit 1;
      if pk is null then
        insert into pockets (household_id, name, owner_member_id, sort_order)
        values (hid, r.names[1], null, r.ord) returning id into pk;
      end if;
      update pockets set is_active = true where id = pk;
      update categories set pocket_id = pk where id = gid;
    end if;
  end loop;

  -- f) Presupuesto por grupo (el de la hoja "Presupuesto" del Excel de la pareja). Ahorro se
  --    queda con lo que sobre del ingreso, así el presupuesto cubre el 100 %.
  if reset_budgets then
    delete from budgets where household_id = hid and member_id is null;
  end if;
  perform public.apply_default_budgets(hid);
end $$;
revoke execute on function public.seed_categories_v3(uuid, boolean) from public, anon, authenticated;

-- Hogares existentes: nueva estructura y los montos del Excel
select public.seed_categories_v3(id, false) from public.households;

-- ============================================================
-- 20261028000011_cierre_de_mes.sql
-- ============================================================

-- Cierre de mes: conciliación con el extracto de cada cuenta, paso de saldos a bolsillos y
-- el ingreso final de cada uno. Un registro por hogar y mes.
create table if not exists public.month_closes (
  id               uuid primary key default gen_random_uuid(),
  household_id     uuid not null references public.households(id) on delete cascade,
  month            text not null check (month ~ '^\d{4}-\d{2}$'),
  -- { "<account_id>": { "at": ..., "lines": n, "matched": n, "added": n, "removed": n } }
  reconciliations  jsonb not null default '{}'::jsonb,
  closed_at        timestamptz,
  closed_by        uuid references auth.users(id),
  summary          jsonb,           -- ingreso final de cada uno al cerrar
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  unique (household_id, month)
);

create trigger month_closes_touch before update on public.month_closes
  for each row execute function public.touch_updated_at();

alter table public.month_closes enable row level security;
create policy "hogar: todo" on public.month_closes for all
  using (household_id in (select public.my_household_ids()))
  with check (household_id in (select public.my_household_ids()));

-- ============================================================
-- 20261114000012_ingresos_por_mes.sql
-- ============================================================

-- Ingresos por mes: el ingreso de cada uno puede cambiar mes a mes (ingresos variables).
-- Un mes sin registro propio usa el último mes anterior que sí tenga. De ahí sale el %
-- de reparto de los gastos compartidos de ESE mes.
create table if not exists public.member_incomes (
  id                 uuid primary key default gen_random_uuid(),
  household_id       uuid not null references public.households(id) on delete cascade,
  member_id          uuid not null references public.members(id) on delete cascade,
  month              text not null check (month ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  monthly_income     bigint not null default 0 check (monthly_income >= 0),
  income_deductions  bigint not null default 0 check (income_deductions >= 0),
  deductions_note    text,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  unique (member_id, month)
);
create index if not exists member_incomes_household_month on public.member_incomes (household_id, month);

create trigger member_incomes_touch before update on public.member_incomes
  for each row execute function public.touch_updated_at();

alter table public.member_incomes enable row level security;
create policy "hogar: todo" on public.member_incomes for all
  using (household_id in (select public.my_household_ids()))
  with check (household_id in (select public.my_household_ids()));

-- Punto de partida: los ingresos actuales valen desde el mes en que empezaron a usar la app
insert into public.member_incomes (household_id, member_id, month, monthly_income, income_deductions, deductions_note)
select m.household_id, m.id, coalesce(h.start_month, to_char(now() at time zone 'America/Bogota', 'YYYY-MM')),
       m.monthly_income, m.income_deductions, m.deductions_note
  from public.members m join public.households h on h.id = m.household_id
on conflict (member_id, month) do nothing;

-- ============================================================
-- 20261115000013_efectivo_y_reembolsos.sql
-- ============================================================

-- Pagos por otros: cuando uno paga la cuenta de varios y los demás le devuelven su parte.
-- El movimiento conserva el valor completo (el que aparece en el banco y se concilia);
-- en el presupuesto, el reparto y el cierre solo cuenta amount − reimbursed_amount.
alter table public.transactions
  add column if not exists reimbursed_amount bigint not null default 0;
alter table public.transactions drop constraint if exists reimbursed_lt_amount;
alter table public.transactions
  add constraint reimbursed_lt_amount check (reimbursed_amount >= 0 and reimbursed_amount < amount);

-- Pagos en efectivo: cada uno tiene su cuenta "Efectivo" (no entra en la conciliación bancaria).
insert into public.accounts (household_id, owner_member_id, name, type)
select m.household_id, m.id, 'Efectivo ' || m.display_name, 'efectivo'
  from public.members m
 where not exists (select 1 from public.accounts a where a.owner_member_id = m.id and a.type = 'efectivo');
update public.accounts set is_active = true where type = 'efectivo';

-- ============================================================
-- 20261117000014_personal_sin_categoria.sql
-- ============================================================

-- Lo personal no lleva categorías: un gasto personal queda identificado con solo saber que es
-- personal (la descripción va en la nota). Lo compartido sigue necesitando grupo.
alter table public.transactions drop constraint if exists identified_complete;
alter table public.transactions add constraint identified_complete check (
  status <> 'identificado'
  or kind not in ('gasto', 'ingreso')
  or (scope is not null and (category_id is not null or kind = 'ingreso' or scope = 'personal'))
);

-- ============================================================
-- 20261201000015_cosas_varias.sql
-- ============================================================

-- Grupo "Cosas varias" con $ 500.000 de presupuesto compartido. Lo que en noviembre de 2026 se
-- clasificó en "Fondo de imprevistos" (o en sus categorías) pasa a "Cosas varias".
do $$
declare
  h record;
  cv uuid;
  fondo uuid;
begin
  for h in select id from public.households loop
    cv := public.upsert_category(h.id, null, 'Cosas varias', 'deseos', false, 10, array['varios', 'cosas varias']);

    insert into public.budgets (household_id, category_id, member_id, mode, amount, remainder_share)
    values (h.id, cv, null, 'fijo', 500000, 0)
    on conflict (category_id, coalesce(member_id, '00000000-0000-0000-0000-000000000000'::uuid))
    do update set mode = 'fijo', amount = 500000, remainder_share = 0;

    select id into fondo from public.categories where household_id = h.id and parent_id is null and name = 'Fondo de imprevistos';
    if fondo is not null then
      update public.transactions t
         set category_id = cv
       where t.household_id = h.id
         and t.month = '2026-11'
         and t.category_id in (select id from public.categories where id = fondo or parent_id = fondo);
    end if;
  end loop;
end $$;

-- ============================================================
-- 20261205000016_aportes_por_persona.sql
-- ============================================================

-- Bolsillos compartidos: cuánto puso cada uno en cada aporte, para saber cuánto tiene cada uno.
-- { "<member_id>": pesos, ... }; null = no se sabe (se reparte en proporción).
alter table public.pocket_movements add column if not exists member_shares jsonb;

-- ============================================================
-- 20261205000017_sin_ahorro_ni_imprevistos.sql
-- ============================================================

-- Se eliminan los grupos y bolsillos "Ahorro" y "Fondo de imprevistos" (estaban vacíos).
-- Lo que sobra del mes, después de lo compartido y del bolsillo Viaje, es el ahorro personal
-- de cada uno. Solo se borra lo que no tiene movimientos.
delete from public.budgets b
 using public.categories c
 where b.category_id = c.id and c.parent_id is null and c.name in ('Ahorro', 'Fondo de imprevistos')
   and not exists (select 1 from public.transactions t join public.categories k on k.id = t.category_id where coalesce(k.parent_id, k.id) = c.id);

delete from public.categories k
 using public.categories c
 where k.parent_id = c.id and c.parent_id is null and c.name in ('Ahorro', 'Fondo de imprevistos')
   and not exists (select 1 from public.transactions t where t.category_id = k.id);

delete from public.categories c
 where c.parent_id is null and c.name in ('Ahorro', 'Fondo de imprevistos')
   and not exists (select 1 from public.categories k where k.parent_id = c.id)
   and not exists (select 1 from public.transactions t where t.category_id = c.id);

delete from public.pockets p
 where p.owner_member_id is null and p.name in ('Ahorro', 'Fondo de imprevistos', 'Imprevistos')
   and not exists (select 1 from public.pocket_movements m where m.pocket_id = p.id)
   and not exists (select 1 from public.transactions t where t.pocket_id = p.id);
