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
