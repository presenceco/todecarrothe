/**
 * Leitura de anúncios de veículos de outros sites (ferramenta analisar_link do servidor MCP) e comparação com o
 * estoque. Funções puras: recebem o HTML já baixado (lib/mcp/links.ts) e os veículos já lidos do Supabase.
 *
 * Ordem de confiança dos dados: dados estruturados da página (JSON-LD schema.org Car/Vehicle/Product) →
 * metatags (Open Graph, product:price) → título e texto da página. O que não for encontrado volta null: o agente
 * ainda recebe o título e um trecho do texto para completar, e nada é inventado.
 */
import { MARCAS } from "@/lib/marcas";
import { moeda } from "@/lib/formato";
import type { VeiculoCatalogo } from "@/lib/tipos";
import { normalizar, resumoVeiculo } from "./estoque";

// ---------- HTML ----------

const ENTIDADES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

export function decodificarEntidades(texto: string) {
  return texto.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (inteira, codigo: string) => {
    if (codigo[0] === "#") {
      const n = codigo[1].toLowerCase() === "x" ? parseInt(codigo.slice(2), 16) : parseInt(codigo.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : "";
    }
    return ENTIDADES[codigo.toLowerCase()] ?? inteira;
  });
}

const limpar = (texto: string | null | undefined) =>
  texto ? decodificarEntidades(texto).replace(/\s+/g, " ").trim() || null : null;

/** Metatags da página (og:*, twitter:*, product:*, description) e o <title>. Chaves em minúsculas. */
export function extrairMetatags(html: string) {
  const metas = new Map<string, string>();
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    const atributo = (nome: string) => tag.match(new RegExp(`\\b${nome}\\s*=\\s*("([^"]*)"|'([^']*)')`, "i"));
    const chave = atributo("property") ?? atributo("name") ?? atributo("itemprop");
    const valor = atributo("content");
    const k = chave?.[2] ?? chave?.[3];
    const v = valor?.[2] ?? valor?.[3];
    if (k && v && !metas.has(k.toLowerCase())) metas.set(k.toLowerCase(), v);
  }
  const titulo = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1];
  return { metas, titulo: limpar(titulo) };
}

/** Texto visível da página, sem scripts, estilos e tags, cortado em `limite` caracteres. */
export function textoVisivel(html: string, limite = 1500) {
  const texto = decodificarEntidades(
    html
      .replace(/<(script|style|noscript|svg|template|iframe)\b[\s\S]*?<\/\1>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<br\s*\/?>|<\/(p|div|li|h[1-6]|tr|section|article)>/gi, "\n")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/[ \t\r\f\v]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
  return texto.length > limite ? `${texto.slice(0, limite).trimEnd()}…` : texto;
}

// ---------- JSON-LD (schema.org) ----------

type Objeto = Record<string, unknown>;
const ehObjeto = (v: unknown): v is Objeto => typeof v === "object" && v !== null && !Array.isArray(v);

function nos(valor: unknown, saida: Objeto[] = []): Objeto[] {
  if (Array.isArray(valor)) valor.forEach((v) => nos(v, saida));
  else if (ehObjeto(valor)) {
    saida.push(valor);
    if (valor["@graph"]) nos(valor["@graph"], saida);
  }
  return saida;
}

const tipos = (o: Objeto) => [o["@type"]].flat().map((t) => String(t).toLowerCase());
const TIPOS_VEICULO = ["car", "vehicle", "motorizedbicycle", "product", "individualproduct"];

/** Texto de um campo que pode ser string, número ou objeto com `name`/`value`. */
function textoDe(valor: unknown): string | null {
  if (typeof valor === "string" || typeof valor === "number") return limpar(String(valor));
  if (Array.isArray(valor)) return textoDe(valor[0]);
  if (ehObjeto(valor)) return textoDe(valor.name ?? valor.value ?? null);
  return null;
}

function precoDe(ofertas: unknown): number | null {
  for (const o of [ofertas].flat()) {
    if (!ehObjeto(o)) continue;
    const preco = numeroBrasileiro(textoDe(o.price ?? o.lowPrice ?? null));
    if (preco) return preco;
  }
  return null;
}

export type DadosEstruturados = {
  nome: string | null;
  marca: string | null;
  modelo: string | null;
  ano: number | null;
  km: number | null;
  preco: number | null;
  descricao: string | null;
  foto: string | null;
};

/** Primeiro veículo/produto descrito em JSON-LD na página, ou null. */
export function extrairJsonLd(html: string): DadosEstruturados | null {
  const blocos = html.match(/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>[\s\S]*?<\/script>/gi) ?? [];
  const candidatos: Objeto[] = [];
  for (const bloco of blocos) {
    const conteudo = bloco.replace(/^<script[^>]*>/i, "").replace(/<\/script>$/i, "");
    try {
      candidatos.push(...nos(JSON.parse(conteudo)));
    } catch {
      // JSON-LD malformado: ignora este bloco.
    }
  }
  const pontuacao = (o: Objeto) => {
    const t = tipos(o);
    if (t.includes("car") || t.includes("vehicle")) return 2;
    return TIPOS_VEICULO.some((x) => t.includes(x)) ? 1 : 0;
  };
  const melhor = candidatos.filter((o) => pontuacao(o) > 0).sort((a, b) => pontuacao(b) - pontuacao(a))[0];
  if (!melhor) return null;

  const ano = numeroBrasileiro(
    textoDe(melhor.vehicleModelDate ?? melhor.modelDate ?? melhor.productionDate ?? melhor.dateVehicleFirstRegistered ?? null)?.slice(0, 4),
  );
  return {
    nome: textoDe(melhor.name ?? null),
    marca: textoDe(melhor.brand ?? melhor.manufacturer ?? null),
    modelo: textoDe(melhor.model ?? null),
    ano: ano && ano >= 1950 && ano <= 2100 ? ano : null,
    km: numeroBrasileiro(textoDe(melhor.mileageFromOdometer ?? null)),
    preco: precoDe(melhor.offers),
    descricao: textoDe(melhor.description ?? null),
    foto: textoDe(melhor.image ?? null),
  };
}

// ---------- Números, anos, marca ----------

/** "89.900", "89.900,00", "R$ 89900" ou "89900.5" → número (ou null). */
export function numeroBrasileiro(texto: string | null | undefined): number | null {
  if (!texto) return null;
  const limpo = texto.replace(/[^\d.,]/g, "");
  if (!limpo) return null;
  let normal = limpo;
  if (/,\d{1,2}$/.test(limpo)) normal = limpo.replace(/\./g, "").replace(",", "."); // 89.900,00
  else if (/\.\d{3}(\.|$)/.test(limpo)) normal = limpo.replace(/\./g, ""); // 89.900
  else normal = limpo.replace(/,/g, ""); // 89900.5 ou 89,900
  const n = Number(normal);
  return Number.isFinite(n) && n > 0 ? n : null;
}

const precoPlausivel = (n: number | null) => (n && n >= 3_000 && n <= 5_000_000 ? Math.round(n) : null);

function precoNoTexto(texto: string) {
  for (const m of texto.matchAll(/R\$\s*([\d.]{4,}(?:,\d{2})?)/g)) {
    const preco = precoPlausivel(numeroBrasileiro(m[1]));
    if (preco) return preco;
  }
  return null;
}

function kmNoTexto(texto: string) {
  const m = texto.match(/(\d{1,3}(?:\.\d{3})+|\d{1,7})\s*(?:km|quil[ôo]metros)\b(?!\s*\/\s*h)/i);
  const km = m ? numeroBrasileiro(m[1]) : null;
  return km !== null && km < 2_000_000 ? km : null;
}

const ANO = "(19[5-9]\\d|20[0-4]\\d)";

/** "2022/2023" → fabricação e modelo; um ano solto → os dois iguais. */
export function anosNoTexto(texto: string) {
  const par = texto.match(new RegExp(`(?<!\\d)${ANO}\\s*/\\s*${ANO}(?!\\d)`));
  if (par) return { fabricacao: Number(par[1]), modelo: Number(par[2]) };
  const solto = texto.match(new RegExp(`(?<![\\d.,])${ANO}(?![\\d.,])`));
  return solto ? { fabricacao: null, modelo: Number(solto[1]) } : null;
}

const APELIDOS: Record<string, string> = {
  vw: "Volkswagen",
  gm: "Chevrolet",
  chevy: "Chevrolet",
  mercedes: "Mercedes-Benz",
  "mercedes benz": "Mercedes-Benz",
  citroen: "Citroën",
  chery: "Caoa Chery",
  "land rover": "Land Rover",
};

/** Marca conhecida que aparece no texto (palavra inteira), com a grafia do cadastro. */
export function marcaNoTexto(texto: string): string | null {
  const t = ` ${normalizar(texto)} `;
  const conhecidas: [string, string][] = [
    ...MARCAS.map((m) => [normalizar(m), m] as [string, string]),
    ...Object.entries(APELIDOS).map(([k, v]) => [normalizar(k), v] as [string, string]),
  ].sort((a, b) => b[0].length - a[0].length); // "land rover" antes de "rover"
  let melhor: { marca: string; posicao: number } | null = null;
  for (const [chave, marca] of conhecidas) {
    const posicao = t.indexOf(` ${chave} `);
    if (posicao >= 0 && (!melhor || posicao < melhor.posicao)) melhor = { marca, posicao };
  }
  return melhor?.marca ?? null;
}

/** Normaliza a marca vinda de dados estruturados ("VOLKSWAGEN", "Chevrolet (GM)") para a grafia do cadastro. */
function marcaConhecida(marca: string | null) {
  return marca ? (marcaNoTexto(marca) ?? marca) : null;
}

// ---------- Anúncio ----------

/** Pedaços do título que são o nome do site ("Corolla XEi 2023 | Webmotors" → "Corolla XEi 2023"). */
function tituloSemSite(titulo: string) {
  return titulo.split(/\s+[|–—]\s+|\s+-\s+(?=[^-]*$)/)[0].trim();
}

export type Anuncio = {
  titulo: string | null;
  descricao: string | null;
  marca: string | null;
  modelo: string | null;
  versao: string | null;
  ano_fabricacao: number | null;
  ano_modelo: number | null;
  km: number | null;
  preco: number | null;
  foto: string | null;
};

/**
 * Lê o anúncio. `modelosConhecidos` são os modelos do estoque (e qualquer outro conhecido): quando o título traz um
 * deles, ele vira o modelo e o resto do título vira a versão provável.
 */
export function lerAnuncio(html: string, modelosConhecidos: readonly string[] = []): Anuncio {
  const ld = extrairJsonLd(html);
  const { metas, titulo: tituloPagina } = extrairMetatags(html);
  const meta = (...chaves: string[]) => {
    for (const c of chaves) {
      const v = limpar(metas.get(c));
      if (v) return v;
    }
    return null;
  };

  const tituloBruto = ld?.nome ?? meta("og:title", "twitter:title") ?? tituloPagina;
  const titulo = tituloBruto ? tituloSemSite(tituloBruto) : null;
  const descricao = ld?.descricao ?? meta("og:description", "description", "twitter:description");
  const corpo = textoVisivel(html, 6000);
  const textoBase = [titulo, descricao].filter(Boolean).join(" · ");

  const marca = marcaConhecida(ld?.marca ?? null) ?? marcaNoTexto(titulo ?? "") ?? marcaNoTexto(textoBase);

  // Modelo: o do JSON-LD; senão, um modelo conhecido que apareça no título (o mais longo: "Corolla Cross" > "Corolla").
  let modelo = ld?.modelo ?? null;
  const tituloNorm = ` ${normalizar(titulo ?? "")} `;
  if (!modelo) {
    const achado = [...new Set(modelosConhecidos)]
      .sort((a, b) => b.length - a.length)
      .find((m) => normalizar(m) && tituloNorm.includes(` ${normalizar(m)} `));
    modelo = achado ?? null;
  }
  // Sem modelo conhecido: a palavra depois da marca no título ("Honda Civic EXL" → "Civic").
  if (!modelo && marca && titulo) {
    const palavras = titulo.split(/\s+/);
    const i = palavras.findIndex((p) => normalizar(p) && normalizar(marca).split(" ").includes(normalizar(p)));
    const seguinte = i >= 0 ? palavras[i + 1] : undefined;
    if (seguinte && !/^\d{4}/.test(seguinte)) modelo = seguinte.replace(/[,;:]$/, "");
  }

  // Versão provável: o que sobra do título depois de marca e modelo, sem anos, preço e km.
  let versao: string | null = null;
  if (titulo && modelo) {
    // Procura o modelo palavra a palavra no título original, para cortar o texto depois dele.
    const palavrasModelo = normalizar(modelo).split(" ").length;
    const palavras = titulo.split(/\s+/);
    const inicio = palavras.findIndex(
      (_, i) => normalizar(palavras.slice(i, i + palavrasModelo).join(" ")) === normalizar(modelo),
    );
    if (inicio >= 0) {
      const resto = palavras
        .slice(inicio + palavrasModelo)
        .join(" ")
        .replace(new RegExp(`(?<!\\d)${ANO}(\\s*/\\s*${ANO})?(?!\\d)`, "g"), " ")
        .replace(/R\$\s*[\d.,]+/g, " ")
        .replace(/\b[\d.]+\s*km\b/gi, " ")
        .replace(/[|•·,;()[\]]+/g, " ")
        .replace(/\s+-\s+.*$/, "")
        .replace(/\s+/g, " ")
        .trim();
      versao = resto && resto.length <= 60 ? resto : null;
    }
  }

  const anos = anosNoTexto(textoBase) ?? anosNoTexto(corpo.slice(0, 1500));
  const anoModelo = ld?.ano ?? anos?.modelo ?? null;
  const fabricacao = anos?.fabricacao ?? null;

  return {
    titulo,
    descricao: descricao && descricao.length > 400 ? `${descricao.slice(0, 400).trimEnd()}…` : descricao,
    marca,
    modelo,
    versao,
    ano_fabricacao: fabricacao,
    ano_modelo: anoModelo,
    km: ld?.km ?? kmNoTexto(textoBase) ?? kmNoTexto(corpo.slice(0, 3000)),
    preco:
      precoPlausivel(ld?.preco ?? null) ??
      precoPlausivel(numeroBrasileiro(meta("product:price:amount", "og:price:amount", "price"))) ??
      precoNoTexto(textoBase) ??
      precoNoTexto(corpo.slice(0, 3000)),
    foto: ld?.foto ?? meta("og:image", "twitter:image"),
  };
}

// ---------- Comparação com o estoque ----------

export type Semelhante = ReturnType<typeof resumoVeiculo> & {
  motivo: string;
  diferenca_preco: number | null;
  diferenca_preco_texto: string | null;
};

/**
 * Veículos do estoque parecidos com o anúncio, no máximo `limite`:
 * 1) mesmo modelo (e mesma marca, se conhecida), do ano e preço mais próximos;
 * 2) modelo de nome parecido ("Onix" → "Onix Sedan", "Corolla" → "Corolla Cross");
 * 3) mesma marca na faixa de preço (±25%);
 * 4) qualquer marca na faixa de preço.
 * `diferenca_preco` = preço do estoque − preço do anúncio (negativo: o da loja é mais barato).
 */
export function compararComEstoque(catalogo: readonly VeiculoCatalogo[], anuncio: Anuncio, limite = 5): Semelhante[] {
  const marca = anuncio.marca ? normalizar(anuncio.marca) : null;
  const modelo = anuncio.modelo ? normalizar(anuncio.modelo) : null;
  const preco = anuncio.preco;
  const ano = anuncio.ano_modelo;

  const mesmaMarca = (v: VeiculoCatalogo) => !marca || normalizar(v.marca) === marca;
  const mesmoModelo = (v: VeiculoCatalogo) => !!modelo && normalizar(v.modelo) === modelo;
  // "Onix" × "ONIX SEDAN", "Corolla" × "Corolla Cross": nome que começa igual, mas pode ser outro carro.
  const modeloParecido = (v: VeiculoCatalogo) => {
    if (!modelo) return false;
    const m = normalizar(v.modelo);
    return m.startsWith(`${modelo} `) || modelo.startsWith(`${m} `);
  };
  const naFaixa = (v: VeiculoCatalogo) => preco !== null && Math.abs(v.preco - preco) <= preco * 0.25;
  const distancia = (v: VeiculoCatalogo) =>
    (ano ? Math.abs(v.anoModelo - ano) * 10_000 : 0) + (preco ? Math.abs(v.preco - preco) : 0);

  const grupos: [string, (v: VeiculoCatalogo) => boolean][] = [
    ["mesmo modelo", (v) => mesmaMarca(v) && mesmoModelo(v)],
    ["modelo parecido", (v) => mesmaMarca(v) && modeloParecido(v)],
    ["mesma marca e faixa de preço", (v) => !!marca && mesmaMarca(v) && naFaixa(v)],
    ["mesma faixa de preço", (v) => naFaixa(v)],
  ];

  const escolhidos: Semelhante[] = [];
  const usados = new Set<string>();
  for (const [motivo, filtro] of grupos) {
    const lista = catalogo.filter((v) => !usados.has(v.slug) && filtro(v)).sort((a, b) => distancia(a) - distancia(b));
    for (const v of lista) {
      if (escolhidos.length >= limite) break;
      usados.add(v.slug);
      const diferenca = preco !== null ? Math.round(v.preco - preco) : null;
      escolhidos.push({
        ...resumoVeiculo(v),
        motivo,
        diferenca_preco: diferenca,
        diferenca_preco_texto:
          diferenca === null ? null : diferenca === 0 ? "mesmo preço" : `${moeda(Math.abs(diferenca))} ${diferenca < 0 ? "mais barato" : "mais caro"} que o anúncio`,
      });
    }
    // Achou o mesmo modelo: os outros grupos só completam se sobrar espaço.
    if (escolhidos.length >= limite) break;
  }
  return escolhidos;
}
