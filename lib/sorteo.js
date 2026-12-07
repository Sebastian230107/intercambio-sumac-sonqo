import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomInt } from 'node:crypto';
import { ErrorDeLista } from './acciones.js';

// Cantidad exacta de participantes. Se cambia con la variable NUM_PARTICIPANTES en Vercel.
const CONFIGURADO = Number.parseInt(process.env.NUM_PARTICIPANTES ?? '', 10);
export const MINIMO = Number.isInteger(CONFIGURADO) && CONFIGURADO >= 3 ? CONFIGURADO : 17;
export const MAXIMO = MINIMO;

// Personas que no pueden tocarse entre sí (en los dos sentidos).
// Cada nombre se busca dentro del nombre registrado, sin importar mayúsculas, tildes ni apellidos.
// Las opciones separadas por | son escrituras posibles del mismo nombre.
const SIN_TOCARSE = [
  {
    a: ['valeria', 'doroty|dorothy', 'tiffany|tifany|tiffani|tifff', 'gabriel', 'nicolas', 'arone'],
    b: ['matias tananta'],
  },
  // Parejas: no pueden tocarse entre sí.
  { a: ['valeria'], b: ['gabriel'] },
  { a: ['doroty|dorothy'], b: ['nicolas'] },
  { a: ['arone'], b: ['tiffany|tifany|tiffani|tifff'] },
];

function palabras(texto) {
  return String(texto)
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function coincide(nombre, patron) {
  const propias = palabras(nombre);
  return patron.split('|').some((opcion) => palabras(opcion).every((w) => propias.includes(w)));
}

const lados = new Map();

// Para cada grupo, de qué lado está este nombre (se calcula una sola vez por nombre).
function ladosDe(nombre) {
  if (!lados.has(nombre)) {
    lados.set(
      nombre,
      SIN_TOCARSE.map((grupo) => ({
        a: grupo.a.some((patron) => coincide(nombre, patron)),
        b: grupo.b.some((patron) => coincide(nombre, patron)),
      })),
    );
  }
  return lados.get(nombre);
}

function pareja(x, y, indice) {
  const lx = ladosDe(x.nombre)[indice];
  const ly = ladosDe(y.nombre)[indice];
  return (lx.a && ly.b) || (lx.b && ly.a);
}

export function puedeTocar(quien, aQuien) {
  if (quien.id === aQuien.id) return false;
  return !SIN_TOCARSE.some((_, indice) => pareja(quien, aQuien, indice));
}

// ¿Pueden todos los que faltan por sortear recibir a alguien distinto de los que quedan libres?
function quedaAsignacionPosible(quienes, receptores) {
  const dueno = new Map();
  const intentar = (q, vistos) => {
    for (const r of receptores) {
      if (vistos.has(r.id) || !puedeTocar(q, r)) continue;
      vistos.add(r.id);
      if (!dueno.has(r.id) || intentar(dueno.get(r.id), vistos)) {
        dueno.set(r.id, q);
        return true;
      }
    }
    return false;
  };
  return quienes.every((q) => intentar(q, new Set()));
}

function obtenerSecreto() {
  const secreto = process.env.SORTEO_SECRETO;
  if (!secreto || !secreto.trim()) {
    throw new ErrorDeLista(
      'Falta configurar la variable SORTEO_SECRETO en el servidor para realizar el sorteo.',
      503,
    );
  }
  return secreto;
}

function derivarClave(secreto, persona) {
  return createHmac('sha256', secreto).update(`${persona.id}:${persona.clave.hash}`).digest();
}

function esRegistroValido(registro) {
  return Boolean(
    registro &&
      typeof registro === 'object' &&
      !Array.isArray(registro) &&
      registro.v === 2 &&
      typeof registro.iv === 'string' &&
      typeof registro.tag === 'string' &&
      typeof registro.dato === 'string',
  );
}

export function cifrarResultado(secreto, persona, receptorId) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', derivarClave(secreto, persona), iv);
  cipher.setAAD(Buffer.from(persona.id, 'utf8'));
  const dato = Buffer.concat([cipher.update(receptorId, 'utf8'), cipher.final()]).toString('base64');
  const tag = cipher.getAuthTag().toString('base64');
  return { v: 2, iv: iv.toString('base64'), tag, dato };
}

export function descifrarResultado(secreto, persona, registro) {
  if (!esRegistroValido(registro) || !persona?.clave?.hash) return null;
  try {
    const decipher = createDecipheriv(
      'aes-256-gcm',
      derivarClave(secreto, persona),
      Buffer.from(registro.iv, 'base64'),
    );
    decipher.setAAD(Buffer.from(persona.id, 'utf8'));
    decipher.setAuthTag(Buffer.from(registro.tag, 'base64'));
    const plano = Buffer.concat([
      decipher.update(Buffer.from(registro.dato, 'base64')),
      decipher.final(),
    ]).toString('utf8');
    return plano || null;
  } catch {
    return null;
  }
}

export function contarSorteos(datos) {
  if (!datos?.sorteo || typeof datos.sorteo !== 'object' || Array.isArray(datos.sorteo)) return 0;
  const ids = new Set((datos.participantes || []).map((p) => p.id));
  let total = 0;
  for (const [giverId, registro] of Object.entries(datos.sorteo)) {
    if (ids.has(giverId) && esRegistroValido(registro)) total++;
  }
  return total;
}

// Quiénes ya sortearon. Solo dice quién, nunca a quién le tocó.
export function idsQueSortearon(datos) {
  if (!datos?.sorteo || typeof datos.sorteo !== 'object' || Array.isArray(datos.sorteo)) return [];
  const ids = new Set((datos.participantes || []).map((p) => p.id));
  return Object.entries(datos.sorteo)
    .filter(([giverId, registro]) => ids.has(giverId) && esRegistroValido(registro))
    .map(([giverId]) => giverId);
}

function leerSorteosValidos(datos, secreto) {
  const porId = new Map(datos.participantes.map((p) => [p.id, p]));
  const asignados = new Map();
  if (!datos.sorteo || typeof datos.sorteo !== 'object' || Array.isArray(datos.sorteo)) {
    return asignados;
  }
  for (const [giverId, registro] of Object.entries(datos.sorteo)) {
    const giver = porId.get(giverId);
    if (!giver) continue;
    const receptorId = descifrarResultado(secreto, giver, registro);
    if (receptorId && receptorId !== giverId && porId.has(receptorId)) {
      asignados.set(giverId, receptorId);
    }
  }
  return asignados;
}

// Solo para el organizador: quién le tocó a quién entre los que ya sortearon.
export function resultadosDelSorteo(datos) {
  const asignados = leerSorteosValidos(datos, obtenerSecreto());
  const nombre = new Map(datos.participantes.map((p) => [p.id, p.nombre]));
  return [...asignados]
    .map(([giverId, receptorId]) => ({ de: nombre.get(giverId), para: nombre.get(receptorId) }))
    .sort((x, y) => x.de.localeCompare(y.de, 'es'));
}

// Cambia la clave de una persona sin perder su resultado del sorteo:
// el resultado está cifrado con su clave, así que se vuelve a cifrar con la nueva.
export function cambiarClaveConservandoGiro(datos, persona, claveNueva) {
  const registro = datos.sorteo?.[persona.id];
  const receptorId = registro ? descifrarResultado(obtenerSecreto(), persona, registro) : null;
  persona.clave = claveNueva;
  if (receptorId) {
    datos.sorteo = { ...datos.sorteo, [persona.id]: cifrarResultado(obtenerSecreto(), persona, receptorId) };
  }
}

export function sortearPara(datos, yo) {
  if (!yo) {
    throw new ErrorDeLista('Tu sesión terminó. Vuelve a entrar con tu clave.', 401);
  }
  if (datos.participantes.length < MINIMO) {
    throw new ErrorDeLista(
      `El sorteo se habilita cuando haya al menos ${MINIMO} participantes.`,
      400,
    );
  }

  const secreto = obtenerSecreto();
  const asignados = leerSorteosValidos(datos, secreto);

  if (asignados.has(yo.id)) {
    return { receptorId: asignados.get(yo.id), primeraVez: false };
  }

  const receptoresUsados = new Set(asignados.values());
  const pendientes = datos.participantes.filter((p) => p.id !== yo.id && !asignados.has(p.id));
  const disponibles = datos.participantes.filter(
    (p) => p.id !== yo.id && !receptoresUsados.has(p.id),
  );

  // Solo se ofrecen receptores con los que todavía se pueda completar el sorteo de los demás.
  const candidatos = disponibles.filter(
    (c) =>
      puedeTocar(yo, c) &&
      quedaAsignacionPosible(
        pendientes,
        // Quien sortea también queda libre como posible receptor de los demás.
        datos.participantes.filter((r) => !receptoresUsados.has(r.id) && r.id !== c.id),
      ),
  );

  if (candidatos.length === 0) {
    throw new ErrorDeLista('No quedan opciones válidas para completar el sorteo.', 409);
  }

  const elegido = candidatos[randomInt(candidatos.length)];
  const sorteoActual =
    datos.sorteo && typeof datos.sorteo === 'object' && !Array.isArray(datos.sorteo)
      ? { ...datos.sorteo }
      : {};
  sorteoActual[yo.id] = cifrarResultado(secreto, yo, elegido.id);
  datos.sorteo = sorteoActual;

  return { receptorId: elegido.id, primeraVez: true };
}
