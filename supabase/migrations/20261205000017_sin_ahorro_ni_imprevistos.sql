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
