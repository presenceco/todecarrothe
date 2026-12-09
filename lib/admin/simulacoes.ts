import "server-only";
import { mascararCpf, formatarCpf } from "@/lib/cpf";
import { anoFabModelo, dataHora, diaMes, km, moeda, telefone } from "@/lib/formato";
import { fotosPublicas } from "@/lib/fotos-veiculo";
import { apagamentoDadosSensiveis } from "@/lib/lgpd";
import { STATUS_SIMULACAO, type StatusSimulacao } from "@/lib/status";
import { POR_PAGINA, termoBusca, type FiltrosLista } from "./filtros";
import { urlsFotosVeiculo } from "./fotos-veiculo";
import { CAMPOS_INDICACAO, paraIndicacao, textoIndicacao, type Indicacao, type LinhaIndicacao } from "./indicacao";
import { exigirAdmin } from "./sessao";

export const STATUS_SIMULACOES = Object.keys(STATUS_SIMULACAO) as StatusSimulacao[];

/** Veículo da simulação: o atual do estoque (se ainda existir) e o retrato gravado no envio. */
export type VeiculoSimulacao = {
  /** Nome e preço do momento do envio (o veículo pode ter mudado ou sido excluído). */
  nome: string;
  preco: number;
  marca: string | null;
  modeloVersao: string | null;
  marcaModelo: string | null;
  anoKm: string | null;
  capa: string | null;
};

export type Simulacao = {
  id: string;
  nome: string;
  /** CPF, nascimento e renda: null depois de apagados (30 dias após o envio, LGPD). */
  cpf: string | null;
  nascimento: string | null;
  whatsapp: string;
  /** Opcional no formulário. */
  email: string | null;
  renda: number | null;
  entrada: number;
  prazo: number;
  /** Parcela mensal que o cliente busca (opcional). */
  parcela: number | null;
  temTroca: boolean;
  trocaModelo: string | null;
  trocaAno: number | null;
  possuiCnh: boolean;
  consentimento: boolean;
  status: StatusSimulacao;
  criadoEm: string;
  /** Quando CPF, nascimento e renda foram apagados; null enquanto estão guardados. */
  dadosApagadosEm: string | null;
  indicacao: Indicacao | null;
  veiculo: VeiculoSimulacao | null;
  valorAproximado: number | null;
  /** Anotações da loja (só a equipe vê). */
  anotacoes: string;
};

const CAMPOS =
  `id, nome, cpf, nascimento, whatsapp, email, renda, entrada, prazo_meses, parcela_desejada, tem_troca, troca_modelo, troca_ano, possui_cnh, consentimento_em, anotacoes, status, created_at, dados_sensiveis_apagados_em, veiculo_nome, veiculo_preco, valor_aproximado, veiculos (marca, modelo, versao, ano_fabricacao, ano_modelo, km, status, publicado, veiculo_fotos (path, ordem)), ${CAMPOS_INDICACAO}`;

type Linha = {
  id: string;
  nome: string;
  cpf: string | null;
  nascimento: string | null;
  whatsapp: string;
  email: string | null;
  renda: number | null;
  entrada: number;
  prazo_meses: number;
  parcela_desejada: number | null;
  tem_troca: boolean;
  troca_modelo: string | null;
  troca_ano: number | null;
  possui_cnh: boolean;
  consentimento_em: string | null;
  anotacoes: string;
  status: string;
  created_at: string;
  dados_sensiveis_apagados_em: string | null;
  cupons: LinhaIndicacao;
  veiculo_nome: string | null;
  veiculo_preco: number | null;
  valor_aproximado: number | null;
  veiculos: {
    marca: string;
    modelo: string;
    versao: string;
    ano_fabricacao: number;
    ano_modelo: number;
    km: number;
    status: string;
    publicado: boolean;
    veiculo_fotos: { path: string; ordem: number }[];
  } | null;
};

/**
 * Capa do veículo de cada simulação: URL pública se o carro está no catálogo; assinada (bucket privado)
 * se ele saiu (vendido, reservado ou rascunho).
 */
async function comCapas(supabase: Awaited<ReturnType<typeof exigirAdmin>>["supabase"], linhas: Linha[]) {
  const simulacoes = linhas.map(paraSimulacao);
  const capas = linhas.flatMap((l, i) => {
    const v = l.veiculos;
    const primeira = v?.veiculo_fotos.length ? [...v.veiculo_fotos].sort((a, b) => a.ordem - b.ordem)[0].path : null;
    return v && primeira && simulacoes[i].veiculo ? [{ i, path: primeira, publica: fotosPublicas(v) }] : [];
  });
  const urls = await urlsFotosVeiculo(supabase, capas);
  capas.forEach((c, k) => (simulacoes[c.i].veiculo!.capa = urls[k]));
  return simulacoes;
}

function paraSimulacao(l: Linha): Simulacao {
  const v = l.veiculos;
  return {
    id: l.id,
    nome: l.nome,
    cpf: l.cpf,
    nascimento: l.nascimento,
    whatsapp: l.whatsapp,
    email: l.email,
    renda: l.renda === null ? null : Number(l.renda),
    entrada: Number(l.entrada),
    prazo: l.prazo_meses,
    parcela: l.parcela_desejada === null ? null : Number(l.parcela_desejada),
    temTroca: l.tem_troca,
    trocaModelo: l.troca_modelo,
    trocaAno: l.troca_ano,
    possuiCnh: l.possui_cnh,
    consentimento: !!l.consentimento_em,
    status: l.status as StatusSimulacao,
    criadoEm: l.created_at,
    dadosApagadosEm: l.dados_sensiveis_apagados_em,
    indicacao: paraIndicacao(l.cupons),
    valorAproximado: l.valor_aproximado === null ? null : Number(l.valor_aproximado),
    anotacoes: l.anotacoes,
    veiculo:
      l.veiculo_nome && l.veiculo_preco !== null
        ? {
            nome: l.veiculo_nome,
            preco: Number(l.veiculo_preco),
            marca: v?.marca ?? null,
            modeloVersao: v ? [v.modelo, v.versao].filter(Boolean).join(" ") : null,
            marcaModelo: v ? `${v.marca} ${v.modelo}` : null,
            anoKm: v ? `${anoFabModelo(v.ano_fabricacao, v.ano_modelo)} · ${km(v.km)}` : null,
            // Preenchida em comCapas (pode precisar de URL assinada).
            capa: null,
          }
        : null,
  };
}

/** "1991-03-12" → "12/03/1991" (data pura, sem fuso). */
export const dataNascimento = (iso: string) => iso.split("-").reverse().join("/");

function aplicarBusca<T extends { or: (filtro: string) => T }>(consulta: T, q: string) {
  const termo = termoBusca(q);
  if (!termo) return consulta;
  let c = consulta;
  for (const palavra of termo.split(" ").slice(0, 5)) {
    const numeros = palavra.replace(/\D/g, "");
    const fone = numeros.length >= 3 ? `,whatsapp.ilike.%${numeros}%` : "";
    c = c.or(`nome.ilike.%${palavra}%,veiculo_nome.ilike.%${palavra}%${fone}`);
  }
  return c;
}

/** Simulações (18/31): mais recentes primeiro, com busca por cliente ou veículo, status e contagens. */
export async function listarSimulacoes(f: FiltrosLista<StatusSimulacao>) {
  const { supabase } = await exigirAdmin();
  const inicio = (f.pagina - 1) * POR_PAGINA;
  let lista = supabase.from("simulacoes").select(CAMPOS, { count: "exact" }).order("created_at", { ascending: false }).range(inicio, inicio + POR_PAGINA - 1);
  if (f.status) lista = lista.eq("status", f.status);
  if (f.indicacao) lista = lista.not("cupom_id", "is", null);
  lista = aplicarBusca(lista, f.q);
  const contar = (status?: StatusSimulacao) => {
    let c = supabase.from("simulacoes").select("id", { count: "exact", head: true });
    if (status) c = c.eq("status", status);
    if (f.indicacao) c = c.not("cupom_id", "is", null);
    return aplicarBusca(c, f.q);
  };
  const comIndicacao = aplicarBusca(supabase.from("simulacoes").select("id", { count: "exact", head: true }).not("cupom_id", "is", null), f.q);
  const [res, indicados, todos, ...porStatus] = await Promise.all([lista, comIndicacao, contar(), ...STATUS_SIMULACOES.map((s) => contar(s))]);
  // Página além da última (link antigo): lista vazia em vez de erro; a paginação mostra o intervalo certo.
  if (res.error && res.error.code !== "PGRST103") throw new Error(`Falha ao ler as simulações: ${res.error.message}`);
  const contagens = Object.fromEntries(STATUS_SIMULACOES.map((s, i) => [s, porStatus[i].count ?? 0])) as Record<StatusSimulacao, number>;
  return { linhas: await comCapas(supabase, (res.data ?? []) as unknown as Linha[]), total: res.count ?? 0, contagens: { todos: todos.count ?? 0, ...contagens }, comIndicacao: indicados.count ?? 0 };
}

export async function obterSimulacao(id: string): Promise<Simulacao | null> {
  const { supabase } = await exigirAdmin();
  const { data } = await supabase.from("simulacoes").select(CAMPOS).eq("id", id).maybeSingle();
  return data ? (await comCapas(supabase, [data as unknown as Linha]))[0] : null;
}

export const cpfMascarado = (cpf: string) => mascararCpf(cpf);

/** No lugar de CPF, nascimento e renda depois da limpeza: "Apagado em 26/11 (LGPD)". */
export const textoApagado = (s: Simulacao) => `Apagado em ${diaMes(s.dadosApagadosEm ?? apagamentoDadosSensiveis(s.criadoEm))} (LGPD)`;

/** "Copiar dados": inclui o CPF completo, que a loja precisa para simular com os bancos (item 5 da seção 9). */
export function textoSimulacao(s: Simulacao) {
  return [
    "Simulação de financiamento · Tô de Carro",
    `Recebida em ${dataHora(s.criadoEm)}`,
    `Status: ${STATUS_SIMULACAO[s.status].rotulo}`,
    "",
    s.veiculo ? `Veículo: ${s.veiculo.nome} (${moeda(s.veiculo.preco)})` : `Sem veículo escolhido · valor aproximado: ${moeda(s.valorAproximado ?? 0)}`,
    "",
    `Nome: ${s.nome}`,
    `CPF: ${s.cpf ? formatarCpf(s.cpf) : textoApagado(s)}`,
    `Nascimento: ${s.nascimento ? dataNascimento(s.nascimento) : textoApagado(s)}`,
    `WhatsApp: ${telefone(s.whatsapp)}`,
    `E-mail: ${s.email ?? "não informado"}`,
    `Renda mensal: ${s.renda !== null ? moeda(s.renda) : textoApagado(s)}`,
    `Possui CNH: ${s.possuiCnh ? "Sim" : "Não"}`,
    "",
    `Entrada: ${moeda(s.entrada)}`,
    `Prazo: ${s.prazo} meses`,
    `Parcela que busca: ${s.parcela ? moeda(s.parcela) : "não informada"}`,
    `Troca: ${s.temTroca ? `Sim, ${s.trocaModelo ?? ""}${s.trocaAno ? ` ${s.trocaAno}` : ""}`.trim() : "Não"}`,
    ...(s.indicacao ? [textoIndicacao(s.indicacao)] : []),
    ...(s.anotacoes.trim() ? ["", `Anotações da loja: ${s.anotacoes.trim()}`] : []),
    "",
    s.consentimento ? "Autorizou o uso dos dados para simulação de crédito." : "",
  ]
    .join("\n")
    .trim();
}
