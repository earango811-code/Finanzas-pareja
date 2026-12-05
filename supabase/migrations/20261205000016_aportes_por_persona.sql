-- Bolsillos compartidos: cuánto puso cada uno en cada aporte, para saber cuánto tiene cada uno.
-- { "<member_id>": pesos, ... }; null = no se sabe (se reparte en proporción).
alter table public.pocket_movements add column if not exists member_shares jsonb;
