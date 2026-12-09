-- E-mail do cliente na simulação de financiamento (opcional no formulário).

alter table public.simulacoes
  add column email text check (email is null or (char_length(email) <= 254 and email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'));
