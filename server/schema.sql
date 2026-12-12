-- Выполнить один раз: Supabase -> SQL Editor -> Run
create table products (
  id text primary key,
  title text not null,
  description text not null,
  price numeric(10,2) not null check (price > 0)   -- цена в USD
);
create table materials (
  id bigint generated always as identity primary key,
  product_id text not null references products(id),
  title text not null,          -- название файла для покупателя
  path text not null            -- путь файла в bucket "materials"
);
create table orders (
  id uuid primary key default gen_random_uuid(),
  token text not null,
  product_id text not null references products(id),
  title text not null,
  email text not null,
  amount numeric(10,2) not null,
  payment_id text unique,       -- ID платежа в Coinso
  pay_url text,                 -- ссылка на платёжную форму Coinso
  status text not null default 'PENDING' check (status in ('PENDING','PAID','EXPIRED')),
  delivery text not null default 'NONE' check (delivery in ('NONE','WAITING_MATERIALS','SENT')),
  created_at timestamptz not null default now(),
  paid_at timestamptz,
  tried_at timestamptz
);
-- RLS без политик: доступ только у сервера с секретным ключом
alter table products enable row level security;
alter table materials enable row level security;
alter table orders enable row level security;

insert into storage.buckets (id, name, public) values ('materials','materials',false);

insert into products values
('ta','Технический анализ PRO','Чтение графиков, рыночная структура и проверка гипотез.',12),
('risk','Риск-менеджмент и управление капиталом','Неопределённость, расчёты и контроль риска.',10),
('crypto','Криптотрейдинг: от биржи до торговой системы','Устройство рынка, инструменты и историческая проверка.',17),
('psy','Психология трейдинга и торговая дисциплина','Эмоции, когнитивные искажения и системное обучение.',10);

-- Если вы уже выполняли СТАРУЮ версию схемы, вместо всего выше выполните только это:
-- alter table orders drop column comment, drop column tx_id;
-- alter table orders add column payment_id text unique, add column pay_url text;
