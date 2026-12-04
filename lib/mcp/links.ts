import "server-only";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/**
 * Download seguro de páginas de anúncios para a ferramenta analisar_link do servidor MCP.
 *
 * O link vem de um cliente no WhatsApp, ou seja, de fora. Por isso o servidor só segue endereços públicos:
 * - só http/https, portas padrão, sem usuário e senha na URL;
 * - o nome é resolvido no DNS e qualquer endereço interno (127.x, 10.x, 192.168.x, 169.254.x, IPv6 local…)
 *   é recusado, antes de cada redirecionamento também (no máximo 4);
 * - tempo total de 8 s, até 2 MB e só páginas HTML.
 */

const TEMPO_MAXIMO_MS = 8_000;
const TAMANHO_MAXIMO = 2 * 1024 * 1024;
const REDIRECIONAMENTOS = 4;

export class LinkRecusado extends Error {}

function ipv4Interno(ip: string) {
  const [a, b] = ip.split(".").map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // CGNAT
    (a === 169 && b === 254) || // link-local, metadados de nuvem
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224 // multicast e reservados
  );
}

/** Endereço que não pode ser acessado pelo servidor (rede interna, local, reservado). */
export function enderecoInterno(ip: string): boolean {
  const versao = isIP(ip);
  if (versao === 4) return ipv4Interno(ip);
  if (versao !== 6) return true;
  const v6 = ip.toLowerCase();
  const mapeado = v6.match(/^(?:0*:)*:?ffff:(\d+\.\d+\.\d+\.\d+)$/); // ::ffff:10.0.0.1
  if (mapeado) return ipv4Interno(mapeado[1]);
  return (
    v6 === "::" ||
    v6 === "::1" ||
    /^f[cd]/.test(v6) || // fc00::/7
    /^fe[89ab]/.test(v6) || // fe80::/10
    v6.startsWith("ff") || // multicast
    v6.startsWith("64:ff9b:") || // NAT64
    v6.startsWith("2001:db8") // documentação
  );
}

/** Primeiro link http(s) de um texto (o agente pode mandar a mensagem inteira do cliente). */
export function primeiroLink(texto: string): URL | null {
  const achado = texto.match(/\bhttps?:\/\/[^\s<>"'`]+/i)?.[0] ?? (/^[\w-]+(\.[\w-]+)+\/\S*$/.test(texto.trim()) ? `https://${texto.trim()}` : null);
  if (!achado) return null;
  try {
    return new URL(achado.replace(/[),.;!?]+$/, ""));
  } catch {
    return null;
  }
}

/** Confere a forma do endereço e se o nome aponta para a internet pública. */
export async function validarDestino(url: URL) {
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new LinkRecusado("Só links http ou https.");
  if (url.username || url.password) throw new LinkRecusado("Link com usuário ou senha não é aceito.");
  if (url.port && url.port !== "443" && url.port !== "80") throw new LinkRecusado("Link com porta fora do padrão não é aceito.");
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host.includes(".") || /\.(local|internal|localhost|lan|home|corp)$/.test(host) || host === "localhost") {
    throw new LinkRecusado("Endereço interno não é aceito.");
  }
  const enderecos = isIP(host) ? [{ address: host }] : await lookup(host, { all: true, verbatim: true }).catch(() => []);
  if (!enderecos.length) throw new LinkRecusado("O site do link não foi encontrado.");
  if (enderecos.some((e) => enderecoInterno(e.address))) throw new LinkRecusado("Endereço interno não é aceito.");
}

function decodificador(contentType: string) {
  const charset = contentType.match(/charset=["']?([\w-]+)/i)?.[1]?.toLowerCase();
  try {
    return new TextDecoder(charset && charset !== "utf8" ? charset : "utf-8");
  } catch {
    return new TextDecoder("utf-8");
  }
}

async function lerCorpo(resposta: Response) {
  const leitor = resposta.body?.getReader();
  if (!leitor) return "";
  const partes: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await leitor.read();
    if (done) break;
    total += value.byteLength;
    if (total > TAMANHO_MAXIMO) {
      await leitor.cancel();
      break; // Usa o que já chegou: o essencial do anúncio costuma estar no começo da página.
    }
    partes.push(value);
  }
  const bytes = new Uint8Array(Math.min(total, TAMANHO_MAXIMO));
  let pos = 0;
  for (const p of partes) {
    bytes.set(p, pos);
    pos += p.byteLength;
  }
  return decodificador(resposta.headers.get("content-type") ?? "").decode(bytes);
}

export type Pagina = { url: URL; html: string };

/** Baixa a página do link, seguindo redirecionamentos com a mesma checagem. Erros vêm como LinkRecusado. */
export async function baixarPagina(inicial: URL): Promise<Pagina> {
  const prazo = AbortSignal.timeout(TEMPO_MAXIMO_MS);
  let url = inicial;
  for (let salto = 0; salto <= REDIRECIONAMENTOS; salto++) {
    await validarDestino(url);
    let resposta: Response;
    try {
      resposta = await fetch(url, {
        redirect: "manual",
        signal: prazo,
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; ToDeCarroBot/1.0; +https://www.todecarrothe.com.br)",
          Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5",
          "Accept-Language": "pt-BR,pt;q=0.9",
        },
      });
    } catch (e) {
      throw new LinkRecusado(
        e instanceof Error && e.name === "TimeoutError" ? "O site demorou demais para responder." : "Não foi possível abrir o link.",
      );
    }

    if (resposta.status >= 300 && resposta.status < 400) {
      const destino = resposta.headers.get("location");
      if (!destino) throw new LinkRecusado("O site redirecionou para um endereço inválido.");
      url = new URL(destino, url);
      continue;
    }
    if (resposta.status === 403 || resposta.status === 429) {
      throw new LinkRecusado("O site bloqueou a leitura automática do anúncio.");
    }
    if (resposta.status === 404 || resposta.status === 410) throw new LinkRecusado("O anúncio não existe mais nesse site.");
    if (!resposta.ok) throw new LinkRecusado(`O site respondeu com erro (${resposta.status}).`);
    const tipo = resposta.headers.get("content-type") ?? "";
    if (tipo && !/html|xml/i.test(tipo)) throw new LinkRecusado("O link não é uma página de anúncio.");
    return { url, html: await lerCorpo(resposta) };
  }
  throw new LinkRecusado("O link redireciona demais.");
}
