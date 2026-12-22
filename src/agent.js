/**
 * agent.js — Fase 2 (DISENO.md §5, §11): este node deja de ser una pieza local y
 * pasa a ser un APARATO DEL VAULT, administrable a distancia desde tus propias apps
 * sin abrir un solo puerto.
 *
 * NO IMPLEMENTA NADA DE ESO: lo hace `@dotrino/remote-agent`, el middleware que ya
 * usan `dotrino-terminal` y `dotrino-ia`. De ahí salen, y por eso no se reescriben
 * aquí: el enrolamiento contra el vault (llave `D` propia + cert `D ← maestra`, la
 * maestra nunca vive aquí), el `identify` firmado en el proxy, el canal cifrado por
 * sesión, el refresco de la lista de revocados, la RENOVACIÓN del cert antes de que
 * venza y el auto-borrado cuando llega un `vault.revoked` firmado por la maestra.
 *
 * Lo único de este archivo es el pegamento: cada payload que llega por una sesión
 * ya autorizada se despacha en `ops.js`, y la respuesta vuelve por el mismo canal
 * cifrado. Autorizar = tener un cert de LA MISMA maestra que este node (eso lo
 * comprueba `verifyChain` dentro del middleware); no hay lista de invitados propia.
 *
 * El `owner` del node se deriva de la maestra a la que está enlazado: es el
 * `ownerId` de la referencia compartible `ownerId + cid` (§3), y se estampa en todo
 * lo que se suba mientras el node esté enlazado.
 */
import { pubkeyId } from '@dotrino/identity/capabilities'
import { startRemoteAgent } from '@dotrino/remote-agent/agent'
import { dataDir, ensureRecord, loadLink } from '@dotrino/remote-agent/link'
import { startAnnounce } from './announce.js'
import { startPublicFetch } from './fetch.js'
import { createOps } from './ops.js'

/** Carpeta de datos del enlace (NO es la de los blobs: el enlace es del aparato). */
export const linkDir = () => process.env.DOTRINO_CONTENT_LINK_DIR || dataDir('dotrino-content')

/** ¿Está este node enlazado a un vault? (sin enlace, Fase 1: solo loopback) */
export const isLinked = (dir = linkDir()) => {
  const link = loadLink(dir)
  return !!(link?.device?.privateJwk && link?.cert && link?.iss)
}

/**
 * Arranca el plano de control del node.
 *
 * @param {{
 *   node?: import('./node.js').ContentNode,
 *   dir?: string, proxyUrl?: string, version?: string|null,
 *   client?: object, quiet?: boolean, onRevoked?: () => void, announce?: boolean,
 *   networkOverride?: string | null
 * }} opts
 *   client: transporte inyectado — SOLO para pruebas (bus en memoria). En
 *   producción lo levanta el middleware con el proxy del ecosistema.
 *   announce: publicarse en el canal del dueño para que un TERCERO con el enlace
 *   pueda encontrar este node (§3.1). Encendido por defecto; se apaga con `false`
 *   en un node que solo quieras usar desde tus propios aparatos.
 * @returns {Promise<import('@dotrino/remote-agent/agent').RemoteAgent & { owner: string, channels: () => string[], served: () => number }>}
 */
export async function startContentAgent ({
  node, dir = linkDir(), proxyUrl, version = null, client, quiet = false, onRevoked, announce = true, networkOverride = null
} = {}) {
  if (!node) throw new Error('startContentAgent: node is required')
  const link = loadLink(dir)
  if (!link?.iss) {
    throw new Error('this node is not linked to a vault. Run first: dotrino-content enroll <code>')
  }

  // El node representa a la maestra que lo certificó: su huella es el `ownerId`.
  // Se resuelve ANTES de abrir el transporte, para que la primera sesión que entre
  // ya encuentre el despachador armado.
  const owner = await pubkeyId(link.iss)
  node.owner = owner
  // `networkOverride`: solo para pruebas, para juzgar un proxio local como si fuera otro.
  const nodeProxy = networkOverride || proxyUrl || link.proxy || null
  const dispatch = createOps(node, { owner, version, proxyUrl: nodeProxy })

  // EL ACTA ANTES DE ARRANCAR. Desde el 2026-12-15 la bóveda no atiende una petición sin
  // sellar, y sin acta en el enlace no se sabe a qué bóvedas sellarla: el agente se quedaría
  // sin lista de aparatos y sin atender a nadie. Un enlace de antes de remote-agent 0.57.0 no
  // la tiene; `ensureRecord` la busca en la caché del proxio y, si no, en la bóveda. Con un
  // transporte inyectado (pruebas) la bóveda de mentira contesta sin sellar y no hace falta.
  if (!client) {
    const rec = await ensureRecord(link, { dir })
    if (!rec.ok) throw new Error(`this node has no trusted record of its account (${rec.reason}); the vault rejects unsealed requests`)
  }

  /** Por dónde va una sesión, mirado como mucho cada 5 s: una subida son miles de partes. */
  /** @type {WeakMap<import('@dotrino/remote-agent/agent').AgentSession, { route: string, at: number }>} */
  const routes = new WeakMap()
  /** @param {import('@dotrino/remote-agent/agent').AgentSession} session */
  async function routeOf (session) {
    const hit = routes.get(session)
    if (hit && Date.now() - hit.at < 5000) return hit.route
    const route = session.direct() && agent.client?.routeTo ? await agent.client.routeTo(session.from) : 'proxy'
    routes.set(session, { route, at: Date.now() })
    return route
  }

  const agent = await startRemoteAgent({
    dir,
    proxyUrl,
    client,
    quiet,
    onRevoked,
    label: 'content',
    onSession: (session) => {
      session.on('message', (msg) => {
        dispatch(msg, { route: () => routeOf(session) })
          .then((reply) => session.send(reply))
          .catch((/** @type {Error} */ e) => session.send({ rid: msg?.rid, ok: false, code: 'failed', error: e.message }))
      })
    }
  })

  if (!quiet) console.log(`[content] control plane ready · owner ${owner.slice(0, 16)}`)

  // ANUNCIO (§3.1): sin esto el node es administrable por sus dueños pero
  // INVISIBLE para quien recibe un enlace — la referencia nombra al dueño, y hay
  // que poder pasar de ahí a «qué nodes suyos están vivos». Reusa la conexión del
  // middleware: nunca se abre una segunda.
  const beacon = announce && agent.client
    ? startAnnounce({ client: agent.client, owner, quiet })
    : null
  // LECTURA PÚBLICA por la red (§16): un tercero con el enlace pide el `cid` en un
  // mensaje suelto y recibe solo lo marcado público. Sin esto, anunciarse no sirve
  // de nada: el enlace nombraría a un node que no contesta a nadie.
  const fetcher = agent.client ? startPublicFetch({ client: agent.client, node, quiet }) : null

  return {
    ...agent,
    owner,
    channels: () => beacon?.channels() || [],
    served: () => fetcher?.served() || 0,
    close () {
      try { fetcher?.close() } catch (_) {}
      try { beacon?.close() } catch (_) {}
      agent.close()
    }
  }
}

export default { startContentAgent, isLinked, linkDir }
