// Modo EN VIVO de todo el sistema. Mientras está activo, un único motor (que sigue corriendo al cambiar de sección)
// toma los teléfonos que procesa el modelo (Teléfonos) como las cámaras del sitio: la que cada teléfono eligió al unirse
// o, si no eligió, en el orden en que se unen (en el patio el primero es cam01 y el segundo cam02), proyecta cada persona detectada al plano con la
// calibración de esa cámara y su pose actual, y va acumulando lo que En vivo e Insights muestran: posiciones,
// rastros, mapa de calor, tiempo en cada zona, rutas y flujos.
import { computed, ref, shallowRef, watch } from "vue";
import { sesion } from "../../core/auth";
import { json, request, socketPersistente } from "../../core/http";
import { colorPersona } from "../../shared/format";
import { api as apiVivo, RELEVO_VIVO, type Detecciones, type EstadoServicio, type EstadoTelefono, type Telefono, type UbicacionPlano } from "../telefonos/api";
import { api, mapaDelSitio, type Camara, type Config, type Mapa, type Punto } from "./api";
import { asignarCamaras, CELDA_CALOR, TOPE_CALOR_PERSONA_S, dentro, entradasPorIntervalo as entradasEntre, filtrarUbicacion, juzgarSalto, partirEnSaltos, resumir, zonasDelLugar, type EstadoFiltro, type EstadoSalto, type ResumenVivo } from "./analisisVivo";
import type { PersonaPlano, RecorridoPlano } from "./components/PlanoSitio.vue";

export { CELDA_CALOR };
export type { ResumenVivo };
import { MENSAJE_PRUEBA, hayFuentesDePrueba, puedeGuardarse } from "./fuentes";
import { construirSesion, uuid, type CargaSesion, type PersonaGuardable, type TrazaViva } from "./sesionVivo";

/** Valor de la opción «En vivo» en los desplegables de sesión. */
export const SESION_VIVO = "__vivo__";
/**
 * Cámaras que toman los teléfonos según la zona del en vivo, por orden de llegada: en el patio la 1, luego la 2 y la 3; en el
 * pasillo del Edificio D la 6 y la 7. Para ubicar a la gente en el plano una cámara necesita referencias calibradas
 * (Modelo/Test Modelo/Modelo/ubicacion/esan). Un sitio sin zonas elegibles usa cam01 y cam02.
 */
const CAMARAS_POR_ZONA: Record<string, string[]> = { Patio: ["cam01", "cam02", "cam03"], "Pasillo del Edificio D": ["cam06", "cam07"] };
/** Zonas grabadas que no se ofrecen para el en vivo: el comedor se ve solo con sus videos. */
const SIN_EN_VIVO = new Set(["Comedor"]);
/** Cámaras de una zona grabada que aún no tiene las suyas en CAMARAS_POR_ZONA. */
const CAMARAS_OTRA_ZONA = ["cam08", "cam09"];

/** Nombre corto de una zona grabada: «Zona grabada 3 · pasillo del Edificio D» → «Pasillo del Edificio D». */
export const nombreZona = (capa: string) => capa.replace(/^Zona grabada \d+\s*·\s*/i, "").replace(/^./, (m) => m.toUpperCase());
/** Las zonas grabadas de un sitio: el patio («sitio») y las demás capas del plano, con su nombre corto. */
export const zonasDelPlano = (capas: { nombre: string }[] | null | undefined) => [
  { clave: "sitio", nombre: "Patio" },
  ...(capas ?? []).map((c) => ({ clave: c.nombre, nombre: nombreZona(c.nombre) })),
];
/** Una detección más vieja que esto ya no se dibuja. */
const VIGENCIA_MS = 2000;
/** Sin grabar, cuánto se conserva el rastro en pantalla de quien dejó de verse (grabando queda toda la captura). */
const RASTRO_MS = 8000;
/** Grabando, recorridos que quedan en el mapa: los de las personas vistas más recientemente. */
const MAX_RECORRIDOS_VIVO = 150;
const PUNTOS_RASTRO = 80;
/** Puntos que se guardan de la historia de cada persona (para su recorrido en Insights). */
const PUNTOS_HISTORIA = 600;
/**
 * Cada cuánto el motor vuelve a ubicar a la gente en el plano. Era cada 250 ms y cada vez el punto se movía solo la mitad
 * de lo que faltaba: iba ~0,4 s detrás de lo que mostraba la cámara. A la celda del calor y a la zona de cada persona se
 * les suma el tiempo real que pasó entre dos vueltas.
 */
const REFRESCO_MS = 100;
/** Lo acumulado (calor, historia, conteo) se repinta una vez por segundo. */
const REPINTAR_MS = 1000;
/** Tope de posiciones guardadas por persona (a una por segundo, más de cinco horas). */
const MAX_TRAZAS = 20000;

// --- Modo global (se recuerda en el navegador) -------------------------------------
const CLAVE_MODO = "modo-vivo";
function leerModo(): boolean {
  try {
    return localStorage.getItem(CLAVE_MODO) === "1";
  } catch {
    return false;
  }
}
/** El sistema está en modo en vivo: En vivo e Insights muestran lo que ven los teléfonos, no una sesión guardada. */
export const modoVivo = ref(leerModo());
/** Se acaba de prender En vivo (no es una recarga con el modo ya prendido): la memoria empieza vacía. */
let empezarLimpio = false;
/** Prende o apaga En vivo. Al prenderlo la memoria del modelo se vacía: una grabación nueva empieza de cero. */
export function fijarModoVivo(valor: boolean) {
  if (valor && !modoVivo.value) empezarLimpio = true;
  modoVivo.value = valor;
  try {
    localStorage.setItem(CLAVE_MODO, valor ? "1" : "0");
  } catch {
    /* localStorage puede estar bloqueado: el modo no se recuerda tras recargar. */
  }
}

/** Una persona en un cuadro: dónde cae en el plano, cuándo se midió (ms), desde dónde la ve su cámara y si fue por el alto de su caja. */
type Observacion = { clave: string; id: number | null; x: number; y: number; alto: number; cam: string; t: number; origen: Punto | null; porPose: boolean };
type Cuadro = { llegada: number; observaciones: Observacion[] };

export type PersonaViva = { clave: string; id: number | null; camaras: string[] };

/** Todo lo que se sabe de una persona con ID global desde que empezó el modo en vivo. */
export type HistoriaViva = {
  id: number;
  primera: number;
  ultima: number;
  camaras: Set<string>;
  puntos: Punto[];
  /** Segundos que pasó dentro de cada zona (una zona dentro de otra cuenta en las dos). */
  zonas: Map<number, number>;
  /** Zonas por las que fue pasando (la más pequeña que la contiene), sin repetir seguidas. */
  secuencia: number[];
  zonaActual: number | null;
  /** Posiciones con su instante y cámara: lo que se guarda al «Guardar captura». */
  trazas: TrazaViva[];
};

export type RanuraVivo = {
  camara: string;
  telefono?: Telefono;
  estado?: EstadoTelefono;
  /** Hay detecciones recientes llegando de este teléfono. */
  activa: boolean;
  personas: number;
  /** El plano no tiene calibración para esta cámara: no se puede proyectar. */
  sinCalibracion: boolean;
  /** Cruces de la línea de conteo en esta captura (ver contarCruces). */
  suben: number;
  regresan: number;
};

/** Altura de una persona (m) y distancia máxima a la que se ubica; más allá es un error, no una persona. */
const ALTURA_PERSONA_M = 1.7;
const ALCANCE_MAX_M = 30;
/** Focal de un teléfono en fracción del ancho del cuadro (≈ 65° de campo de visión horizontal). */
const FOCAL_RELATIVA = 0.78;

/**
 * De la caja de una persona en el cuadro a metros del plano, para un teléfono que se mueve y no está donde estuvo
 * la cámara del Build: no depende de cómo apunte (inclinación) sino de la posición y el rumbo del teléfono en el plano
 * (los de su cámara en Configuración). La distancia sale del tamaño de la persona (d = f · 1.70 m / alto en píxeles) y
 * el lado, de dónde queda en el cuadro: el punto está a esa distancia en la dirección del rumbo girada por el ángulo
 * que le corresponde a su posición horizontal. Con la caja casi tan alta como el cuadro (muy cerca) la distancia
 * pierde sentido y no se ubica.
 */
export function proyectorAlcance(camara: Camara | undefined, mapa: Mapa): ((caja: [number, number, number, number], anchoFrame: number, altoFrame: number) => Punto | null) | null {
  if (!camara?.position) return null;
  const [px, py] = camara.position;
  const rumbo = ((camara.angle_deg ?? 0) * Math.PI) / 180;
  const [x0, y1] = mapa.origen_m;
  const [anchoM, altoM] = [mapa.tam_px[0] / mapa.px_por_metro, mapa.tam_px[1] / mapa.px_por_metro];
  const margen = 3;
  return ([bx1, by1, bx2, by2], anchoFrame, altoFrame) => {
    const alto = by2 - by1;
    if (!(alto > 8) || alto > altoFrame * 0.97) return null;
    const f = FOCAL_RELATIVA * anchoFrame;
    const distancia = (f * ALTURA_PERSONA_M) / alto;
    if (!Number.isFinite(distancia) || distancia > ALCANCE_MAX_M) return null;
    // A la derecha del centro del cuadro es girar en sentido horario (el plano tiene y hacia arriba).
    const lado = Math.atan(((bx1 + bx2) / 2 - anchoFrame / 2) / f);
    const x = px + distancia * Math.cos(rumbo - lado);
    const y = py + distancia * Math.sin(rumbo - lado);
    if (x < x0 - margen || x > x0 + anchoM + margen || y > y1 + margen || y < y1 - altoM - margen) return null;
    return [x, y];
  };
}

/** Focal de un teléfono en fracción del lado mayor del cuadro (la de los videos del pasillo: 600 px de 832), también con el teléfono en vertical. */
const FOCAL_LADO = 0.72;
/** Hasta dónde se ubica por la pose de la cámara en una zona grabada: lo más lejano del pasillo queda a ~40 m. */
const ALCANCE_ZONA_M = 45;

/**
 * Persona de una zona grabada cuyo teléfono no reconoce la vista: se ubica con la posición y el rumbo de su cámara en el plano, la distancia
 * por su tamaño y el lado por dónde queda en el cuadro. Es aproximado y supone que el teléfono apunta como su cámara, pero dibuja.
 */
function proyectarPorPose(camara: Camara | undefined, [x1, y1, x2, y2]: number[], anchoFrame: number, altoFrame: number): Punto | null {
  if (!camara?.position) return null;
  const alto = y2 - y1;
  if (!(alto > 8) || alto > altoFrame * 0.97) return null;
  const f = FOCAL_LADO * Math.max(anchoFrame, altoFrame);
  const distancia = (f * ALTURA_PERSONA_M) / alto;
  if (!Number.isFinite(distancia) || distancia > ALCANCE_ZONA_M) return null;
  const rumbo = ((camara.angle_deg ?? 0) * Math.PI) / 180;
  const lado = Math.atan(((x1 + x2) / 2 - anchoFrame / 2) / f);
  return [camara.position[0] + distancia * Math.cos(rumbo - lado), camara.position[1] + distancia * Math.sin(rumbo - lado)];
}

// --- Estado del motor (uno solo para toda la aplicación) ------------------------
const sitio = ref("");
const config = shallowRef<Config>();
const mapa = computed(() => mapaDelSitio(config.value));
const camaras = computed(() => config.value?.cameras);
/** Zonas de la zona grabada del en vivo, de la más pequeña a la más grande (en el pasillo no cuentan las del comedor, que es el 2.º piso). */
const zonas = computed(() => [...zonasDelLugar(config.value?.zones ?? [], claveVivo.value, config.value?.plano?.capas)].sort((a, b) => a.area_m2 - b.area_m2));
const telefonos = ref<Telefono[]>([]);
const servicio = ref<EstadoServicio>();
const ultimoServicio = ref(0);
const ahora = ref(Date.now());
const error = ref("");
/** Cuándo empezó (o se reinició) la sesión en vivo. */
const inicio = ref(Date.now());
/** Teléfono → cámara (índice). Se conserva mientras el teléfono siga: si el primero se va, cam01 queda libre para el siguiente. */
const asignacion = new Map<string, number>();
const asignacionVersion = ref(0);
const sockets = new Map<string, () => void>();
const cuadros = new Map<string, Cuadro>();
const rastros = new Map<string, { puntos: Punto[]; visto: number; color: string }>();
const suavizadas = new Map<string, Punto>();
/** Último punto bueno de cada persona, para no seguir los saltos de su ubicación (ver juzgarSalto). */
const saltos = new Map<string, EstadoSalto>();
/** Posición y velocidad filtradas de cada persona (ver filtrarUbicacion): sin el temblor de la ubicación en la línea de vista. */
const filtros = new Map<string, EstadoFiltro>();
/** Pasado esto sin verla, se olvida su último punto bueno (igual ya alcanzaría a estar en cualquier lugar del plano). */
const OLVIDAR_SALTO_MS = 30_000;
/**
 * Personas que el modelo memorizó (con ID global) mientras se graba, las ubique o no el plano: la captura las guarda a
 * todas (con su recorrido si lo tienen). Una caja sin ID no cuenta: puede ser un falso positivo pasajero.
 */
type Memorizada = { primera: number; ultima: number; camaras: Set<string> };
const memorizadas = new Map<number, Memorizada>();
function memorizar(m: Detecciones, cid: string | undefined) {
  const t = Date.now();
  for (const p of m.people ?? []) {
    if (p.global_id == null) continue;
    const r = memorizadas.get(p.global_id) ?? { primera: t, ultima: t, camaras: new Set<string>() };
    r.ultima = t;
    if (cid) r.camaras.add(cid);
    memorizadas.set(p.global_id, r);
  }
}

/** Teléfono del que sale la posición de cada persona (ver componer). */
const camaraPreferida = new Map<string, string>();
/** Otra cámara toma a una persona solo si la ve al menos esto más grande que la que ya la ubicaba. */
const CAMBIO_DE_CAMARA = 1.3;
/** Cada cuánto se guarda sola la captura que se está grabando. */
const AUTOGUARDADO_MS = 30_000;

// --- Conteo por sentido ---------------------------------------------------------------------
// Para validar el modelo: en cada cámara se cuenta quién cruza una línea horizontal a media altura del cuadro, por el pie
// de su caja. «Suben» los que la cruzan hacia arriba de la imagen (se alejan de la cámara) y «regresan» los que la
// cruzan hacia abajo (vienen hacia ella). Cuenta a cada track del modelo en esa cámara (su local_id), tenga o no ID
// global: un ID que llega después se le asigna igual. Cada
// cruce cuenta una vez; quien sube y vuelve cuenta una en cada sentido. No depende de que el teléfono se ubique en el plano.
/** Altura de la línea de conteo (fracción del alto del cuadro, desde arriba). */
export const LINEA_CONTEO = 0.5;
/** Hay que pasar de un lado a otro de esta banda para contar: el temblor de la caja sobre la línea no suma cruces. */
const BANDA_CONTEO = 0.06;
/** Un track que no se ve en este tiempo se olvida (su cruce ya contado queda). */
const VIDA_TRACK_MS = 60_000;

type Sentido = "sube" | "regresa";
type TrackConteo = { lado: "arriba" | "abajo" | null; visto: number; id: number | null };
type Cruce = { camara: string; sentido: Sentido; track: TrackConteo };
/** Lo contado de un sentido: total y con o sin ID global. */
export type CuentaSentido = { total: number; conId: number; sinId: number };
export type ConteoCamara = { camara: string; sube: CuentaSentido; regresa: CuentaSentido };

const tracksConteo = new Map<string, TrackConteo>();
const cruces: Cruce[] = [];
const conteo = shallowRef<ConteoCamara[]>([]);

function contarCruces(tel: string, cid: string, m: Detecciones) {
  if (!m.frame_h) return;
  const t = Date.now();
  for (const p of m.people ?? []) {
    const clave = `${tel}:${p.local_id}`;
    const track = tracksConteo.get(clave) ?? { lado: null, visto: t, id: null };
    track.visto = t;
    if (p.global_id != null) track.id = p.global_id;
    const pie = p.box[3] / m.frame_h;
    const lado = pie < LINEA_CONTEO - BANDA_CONTEO ? "arriba" : pie > LINEA_CONTEO + BANDA_CONTEO ? "abajo" : track.lado;
    if (track.lado && lado && lado !== track.lado) cruces.push({ camara: cid, sentido: lado === "arriba" ? "sube" : "regresa", track });
    track.lado = lado;
    tracksConteo.set(clave, track);
  }
}

const cuentaVacia = (): CuentaSentido => ({ total: 0, conId: 0, sinId: 0 });

/** Lo contado por cámara (las de camarasVivo, en su orden), con el ID que cada track tiene ahora. */
function resumirConteo(): ConteoCamara[] {
  const filas = new Map(camarasVivo.value.map((camara) => [camara, { camara, sube: cuentaVacia(), regresa: cuentaVacia() }]));
  for (const c of cruces) {
    const fila = filas.get(c.camara);
    if (!fila) continue;
    const cuenta = fila[c.sentido];
    cuenta.total++;
    if (c.track.id != null) cuenta.conId++;
    else cuenta.sinId++;
  }
  return [...filas.values()];
}

// --- Unión por posición ---------------------------------------------------------------
// Red de seguridad para cuando el Re-ID del modelo le da IDs distintos a la misma persona en cámaras distintas: dos IDs que
// dos cámaras distintas ubican muy cerca se muestran como un solo punto. Nunca se unen dos IDs que ve una misma cámara
// (una cámara no le da dos IDs a una persona en el mismo cuadro), y la unión se mantiene un poco más allá del radio
// con que nació para que no parpadee.
const RADIO_UNION = 1.2;
const RADIO_UNION_MANTENER = 1.8;
const VIDA_UNION_MS = 3000;
const CLAVE_UNION = "union-por-posicion";
function leerUnion(): boolean {
  try {
    return localStorage.getItem(CLAVE_UNION) !== "0";
  } catch {
    return true;
  }
}
/** Se une por posición a quien dos cámaras distintas ubican casi en el mismo lugar (se recuerda en el navegador). */
export const unirPorPosicion = ref(leerUnion());
export function fijarUnion(valor: boolean) {
  unirPorPosicion.value = valor;
  try {
    localStorage.setItem(CLAVE_UNION, valor ? "1" : "0");
  } catch {
    /* sin localStorage no se recuerda */
  }
}
/** Cuántas personas se están mostrando como una sola ahora mismo. */
export const unidasAhora = ref(0);
/** Pares unidos y el último instante en que siguieron cerca. */
const uniones = new Map<string, number>();
/** ID que se unió a otro (el de la derecha): su captura no debe contarse como otra persona. */
const idsUnidos = new Map<number, number>();

type Fusionable = { x: number; y: number; peso: number; id: number | null; camaras: Set<string>; altoMax: number; camMejor: string; t: number; origen: Punto | null; porPose: boolean };
function unirCercanas(acumulado: Map<string, Fusionable>, t: number): void {
  if (!unirPorPosicion.value || acumulado.size < 2) {
    uniones.clear();
    unidasAhora.value = 0;
    return;
  }
  const par = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);
  const claves = [...acumulado.keys()].sort((a, b) => (acumulado.get(a)!.id ?? 0) - (acumulado.get(b)!.id ?? 0));
  const usadas = new Set<string>();
  let unidas = 0;
  for (let i = 0; i < claves.length; i++) {
    const ka = claves[i];
    if (usadas.has(ka)) continue;
    const a = acumulado.get(ka)!;
    let mejor: string | null = null;
    let distanciaMejor = Infinity;
    for (let j = i + 1; j < claves.length; j++) {
      const kb = claves[j];
      if (usadas.has(kb)) continue;
      const b = acumulado.get(kb)!;
      if ([...a.camaras].some((c) => b.camaras.has(c))) continue;
      const d = Math.hypot(a.x / a.peso - b.x / b.peso, a.y / a.peso - b.y / b.peso);
      const viva = t - (uniones.get(par(ka, kb)) ?? -Infinity) < VIDA_UNION_MS;
      if (d <= (viva ? RADIO_UNION_MANTENER : RADIO_UNION) && d < distanciaMejor) [mejor, distanciaMejor] = [kb, d];
    }
    if (!mejor) continue;
    const b = acumulado.get(mejor)!;
    uniones.set(par(ka, mejor), t);
    usadas.add(ka);
    usadas.add(mejor);
    // Un solo punto: el promedio de lo que ubican las dos cámaras, con más peso a la que la ve más grande.
    const [wa, wb] = [a.altoMax, b.altoMax];
    a.x = (a.x / a.peso) * wa + (b.x / b.peso) * wb;
    a.y = (a.y / a.peso) * wa + (b.y / b.peso) * wb;
    a.peso = wa + wb;
    b.camaras.forEach((c) => a.camaras.add(c));
    if (b.altoMax > a.altoMax) [a.camMejor, a.origen, a.porPose] = [b.camMejor, b.origen, b.porPose];
    a.altoMax = Math.max(wa, wb);
    a.t = Math.max(a.t, b.t);
    if (b.id != null && a.id != null) idsUnidos.set(b.id, a.id);
    acumulado.delete(mejor);
    rastros.delete(mejor);
    suavizadas.delete(mejor);
    saltos.delete(mejor);
    filtros.delete(mejor);
    unidas++;
  }
  for (const [k, visto] of [...uniones]) if (t - visto > VIDA_UNION_MS) uniones.delete(k);
  unidasAhora.value = unidas;
}
const celdas = new Map<string, { cx: number; cy: number; s: number }>();
/** Lo que lleva sumado cada persona a cada celda del calor («id|celda»): hasta TOPE_CALOR_PERSONA_S. */
const aporteCalor = new Map<string, number>();
const historia = new Map<number, HistoriaViva>();
const densidadMax = new Map<number, number>();
const vivas = shallowRef<{ personas: PersonaPlano[]; recorridos: RecorridoPlano[]; lista: PersonaViva[] }>({ personas: [], recorridos: [], lista: [] });
const calor = shallowRef<[number, number, number][]>([]);
/** Foto de la historia, renovada una vez por segundo: lo que lee Insights. */
const historias = shallowRef<HistoriaViva[]>([]);
/**
 * Personas con ID que ningún teléfono ubicó en el plano (su cuadro no se parece a las referencias de su cámara): Insights
 * las cuenta (personas y cuánto se vieron) aunque no tengan recorrido, y avisa cuántas son. Sin esto, con un
 * teléfono que no reconoce el patio Insights quedaba en cero aunque el modelo viera e identificara a la gente.
 */
const sinUbicar = ref(0);

/** La historia para Insights: las ubicadas en el plano y, sin recorrido, las memorizadas que no se ubicaron. */
function fotoHistorias(): HistoriaViva[] {
  const ubicadas = [...historia.values()].map((h) => ({ ...h, camaras: new Set(h.camaras), zonas: new Map(h.zonas), puntos: [...h.puntos], secuencia: [...h.secuencia] }));
  const conRecorrido = new Set(historia.keys());
  const solas: HistoriaViva[] = [];
  for (const [id, r] of memorizadas) {
    // Un ID que se unió a otro por posición es la misma persona: no cuenta como otra.
    if (conRecorrido.has(id) || (idsUnidos.has(id) && conRecorrido.has(idsUnidos.get(id)!))) continue;
    solas.push({ id, primera: r.primera, ultima: r.ultima, camaras: new Set(r.camaras), puntos: [], zonas: new Map(), secuencia: [], zonaActual: null, trazas: [] });
  }
  sinUbicar.value = solas.length;
  return [...ubicadas, ...solas];
}
let ultimaVuelta = 0;
let ultimoRepintado = 0;
/** Identificador de la captura en vivo actual: guardar otra vez la actualiza; Reiniciar empieza una nueva. */
let sesionId = uuid();
/** Posiciones que ya estaban guardadas en el último guardado: sin posiciones nuevas no se vuelve a guardar. */
let trazasGuardadas = 0;
let sondeo: ReturnType<typeof setInterval> | undefined;
let reloj: ReturnType<typeof setInterval> | undefined;
let sondeoConfig: ReturnType<typeof setInterval> | undefined;
let sondeoGuardado: ReturnType<typeof setInterval> | undefined;
let cierraServicio: (() => void) | undefined;
let corriendo = false;

const camaraDe = (id: string) => camarasVivo.value[asignacion.get(id) ?? -1];
const proyectores = computed(() => {
  const m = mapa.value;
  return new Map(camarasVivo.value.map((cid) => [cid, m ? proyectorAlcance(camaras.value?.find((c) => c.camera_id === cid), m) : null] as const));
});

/** Cada teléfono a su cámara: la que eligió al unirse o, si no eligió, la de su número de ingreso (ver asignarCamaras). */
function asignar(lista: Telefono[]) {
  const nueva = asignarCamaras(lista, camarasVivo.value, asignacion);
  for (const id of [...cuadros.keys()]) if (!nueva.has(id)) cuadros.delete(id);
  asignacion.clear();
  for (const [id, i] of nueva) asignacion.set(id, i);
  asignacionVersion.value++;
}

// --- Ajuste fino de la ubicación en el plano ------------------------------------------
// Ubicar por el tamaño de la persona tiene unos decímetros de error y, si el teléfono no está justo donde se puso su
// cámara, un corrimiento parejo. Se corrige con un desplazamiento en metros (por defecto ninguno) que se
// mueve con los botones del plano y se recuerda en el navegador; lo que aun así cae fuera del piso pasa al borde más cercano.
const CLAVE_AJUSTE = "ajuste-vivo-2";
const AJUSTE_INICIAL = { dx: 0, dy: 0 };
function leerAjuste() {
  try {
    const a = JSON.parse(localStorage.getItem(CLAVE_AJUSTE) ?? "null");
    if (a && Number.isFinite(a.dx) && Number.isFinite(a.dy)) return { dx: a.dx as number, dy: a.dy as number };
  } catch {
    /* sin localStorage se usa el ajuste inicial */
  }
  return { ...AJUSTE_INICIAL };
}
/** Desplazamiento (m) que se suma a toda posición ubicada con los teléfonos: dx a la derecha, dy hacia arriba del plano. */
export const ajusteMapa = ref(leerAjuste());
function guardarAjuste() {
  try {
    localStorage.setItem(CLAVE_AJUSTE, JSON.stringify(ajusteMapa.value));
  } catch {
    /* el ajuste no se recuerda tras recargar */
  }
}
export function moverMapa(dx: number, dy: number) {
  const redondo = (v: number) => Math.round(v * 100) / 100;
  ajusteMapa.value = { dx: redondo(ajusteMapa.value.dx + dx), dy: redondo(ajusteMapa.value.dy + dy) };
  guardarAjuste();
}
export function reponerAjusteMapa() {
  ajusteMapa.value = { ...AJUSTE_INICIAL };
  guardarAjuste();
}

function dentroDe(p: Punto, poligono: Punto[]): boolean {
  let dentro = false;
  for (let i = 0, j = poligono.length - 1; i < poligono.length; j = i++) {
    const [xi, yi] = poligono[i];
    const [xj, yj] = poligono[j];
    if (yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) dentro = !dentro;
  }
  return dentro;
}

/** El punto, o el más cercano del borde del piso si cae fuera de él. */
function alPiso(p: Punto, piso: Punto[] | null | undefined): Punto {
  if (!piso || piso.length < 3 || dentroDe(p, piso)) return p;
  let mejor = p;
  let distancia = Infinity;
  for (let i = 0; i < piso.length; i++) {
    const [ax, ay] = piso[i];
    const [bx, by] = piso[(i + 1) % piso.length];
    const [dx, dy] = [bx - ax, by - ay];
    const largo = dx * dx + dy * dy;
    const t = largo > 0 ? Math.max(0, Math.min(1, ((p[0] - ax) * dx + (p[1] - ay) * dy) / largo)) : 0;
    const q: Punto = [ax + t * dx, ay + t * dy];
    const d = Math.hypot(q[0] - p[0], q[1] - p[1]);
    if (d < distancia) [distancia, mejor] = [d, q];
  }
  return mejor;
}

/** El en vivo es en una zona grabada que no es el patio. */
const enZonaGrabada = () => !!claveVivo.value && claveVivo.value !== "sitio";

/** El piso de la zona del en vivo: el de su capa o, en el patio, el del sitio. Con el del patio, la gente de otra zona se iba a su borde. */
function pisoDeLaZona(): Punto[] | null | undefined {
  const plano = config.value?.plano;
  const capa = plano?.capas?.find((c) => c.nombre === claveVivo.value);
  return capa ? capa.piso_m : plano?.piso_m;
}

// --- Ubicación de los teléfonos en el plano ----------------------------------------------
// El modelo manda, con las cajas de cada cuadro, la homografía de sus píxeles a metros del plano (Modelo/Test Modelo/ubicacion.py):
// compara el cuadro con imágenes de referencia calibradas de cada cámara, así que vale aunque el teléfono se mueva en la mano.
/** Teléfonos cuyo último cuadro el modelo ubicó en el plano de este sitio. */
const ubicados = shallowRef<Set<string>>(new Set());

function proyectarCalibrado(c: UbicacionPlano, x: number, y: number, anchoFrame: number): Punto | null {
  const k = c.ancho / anchoFrame;
  const [u, v] = [x * k, y * k];
  const h = c.H;
  const w = h[6] * u + h[7] * v + h[8];
  if (!Number.isFinite(w) || Math.abs(w) < 1e-9) return null;
  const [X, Y] = [(h[0] * u + h[1] * v + h[2]) / w, (h[3] * u + h[4] * v + h[5]) / w];
  return Number.isFinite(X) && Number.isFinite(Y) && Math.abs(X) < 80 && Math.abs(Y) < 80 ? [X, Y] : null;
}

function alDetecciones(id: string, ev: MessageEvent) {
  let m: Detecciones;
  try {
    m = JSON.parse(ev.data as string) as Detecciones;
  } catch {
    return;
  }
  const cid = camaraDe(id);
  if (grabando.value) memorizar(m, cid);
  if (grabando.value && cid) contarCruces(id, cid, m);
  // Solo un cuadro que el modelo ubicó en el plano de este sitio entra al plano: estimar por el tamaño de la persona lo
  // ponía mal y duplicaba a la gente. Sin ubicación el teléfono se ve igual en Teléfonos, pero no en el plano.
  const plano = m.plano && m.plano.sitio === sitio.value && m.plano.H?.length === 9 ? m.plano : null;
  if (plano ? !ubicados.value.has(id) : ubicados.value.has(id)) {
    const nuevos = new Set(ubicados.value);
    if (plano) nuevos.add(id);
    else nuevos.delete(id);
    ubicados.value = nuevos;
  }
  if (!cid) return;
  // Sin ubicación el teléfono sigue transmitiendo: su ranura cuenta como activa y En vivo avisa que no reconoce el patio
  // (antes se ignoraba el cuadro y la cámara figuraba apagada, sin aviso).
  // En una zona grabada, sin reconocer la vista, va por la pose de su cámara (ver proyectarPorPose); en el patio no: ahí sigue sin dibujarse.
  const camara = !plano && enZonaGrabada() ? camaras.value?.find((c) => c.camera_id === cid) : undefined;
  if ((!plano && !camara?.position) || !m.frame_w || !m.frame_h || Date.now() < descartarHasta) {
    cuadros.set(id, { llegada: Date.now(), observaciones: [] });
    return;
  }
  const observaciones: Observacion[] = [];
  // La hora del modelo (la misma para todos los teléfonos): el filtro mide el tiempo entre dos medidas con ella, no con la
  // llegada, que se atrasa o se adelanta con la red.
  const medida = Number.isFinite(m.ts) && m.ts > 0 ? m.ts * 1000 : Date.now();
  const origen = camaras.value?.find((c) => c.camera_id === cid)?.position ?? null;
  for (const p of m.people ?? []) {
    // Solo quien tiene ID global va al plano: sin él, la misma persona que otra cámara ya identificó saldría dos veces.
    if (p.global_id == null) continue;
    const [x1, y1, x2, y2] = p.box;
    // Con los pies cortados por el borde del cuadro la proyección no vale (igual que en el Build).
    if (y2 >= m.frame_h - 3) continue;
    const bruto = plano ? proyectarCalibrado(plano, (x1 + x2) / 2, y2, m.frame_w) : proyectarPorPose(camara, p.box, m.frame_w, m.frame_h);
    if (!bruto) continue;
    const punto = alPiso([bruto[0] + ajusteMapa.value.dx, bruto[1] + ajusteMapa.value.dy], pisoDeLaZona());
    observaciones.push({
      clave: p.global_id != null ? `g${p.global_id}` : `${cid}-${p.local_id}`,
      id: p.global_id,
      x: punto[0],
      y: punto[1],
      alto: Math.max(1, y2 - y1),
      cam: cid,
      t: medida,
      origen,
      porPose: !plano,
    });
  }
  cuadros.set(id, { llegada: Date.now(), observaciones });
}

function sincronizarSockets() {
  for (const [id, cierra] of [...sockets]) {
    if (corriendo && asignacion.has(id)) continue;
    cierra();
    sockets.delete(id);
  }
  if (!corriendo) return;
  for (const id of asignacion.keys()) {
    if (!sockets.has(id)) sockets.set(id, socketPersistente(`${RELEVO_VIVO}/${id}/detections/watch`, false, (ev) => alDetecciones(id, ev)));
  }
}

/**
 * Le dice a backend-vivo que el en vivo está prendido, en qué zona y con qué cámaras (o que se apagó): la página de los
 * teléfonos lo lee para preguntar «¿qué cámara eres?» antes de unirse. Se renueva en cada sondeo; si la web se cierra, vence solo.
 */
function publicarEnVivo(activo: boolean) {
  const estado = activo ? { activo: true, zona: zonaVivo.value ?? config.value?.site.name ?? "", camaras: camarasVivo.value } : { activo: false };
  apiVivo.fijarEnVivo(estado).catch(() => undefined);
}

async function sondear() {
  publicarEnVivo(true);
  try {
    telefonos.value = await apiVivo.telefonos();
    error.value = "";
    asignar(telefonos.value);
    seGuardaLaCaptura();
    sincronizarSockets();
  } catch (e) {
    error.value = (e as Error).message;
  }
}

/** Plano, cámaras (con su pose) y zonas del sitio; se relee para que mover una cámara en Configuración cuente enseguida. */
async function cargarConfig() {
  const quien = sitio.value;
  if (!quien) return;
  try {
    const nueva = await api.config(quien);
    if (quien === sitio.value) config.value = nueva;
  } catch {
    /* se reintenta en el próximo sondeo */
  }
}

/**
 * Une lo que ven los teléfonos: un ID es una sola persona en el plano. Su posición sale de una sola cámara, la que la ve
 * más grande (más cerca), y se queda con ella mientras la siga viendo y otra no la vea bastante más grande: promediar
 * o alternar entre cámaras calibradas de forma distinta dejaba dos rastros paralelos de la misma persona.
 */
function componer() {
  const t = Date.now();
  ahora.value = t;
  // Tiempo real desde la vuelta anterior (con tope: una pestaña en segundo plano no suma de golpe minutos).
  const dt = ultimaVuelta ? Math.min(1, Math.max(0, (t - ultimaVuelta) / 1000)) : REFRESCO_MS / 1000;
  ultimaVuelta = t;
  type Acum = Fusionable;
  const vistas = new Map<string, { tel: string; cid: string | undefined; o: Observacion }[]>();
  for (const [tel, cuadro] of cuadros) {
    if (t - cuadro.llegada > VIGENCIA_MS) continue;
    const cid = camaraDe(tel);
    for (const o of cuadro.observaciones) {
      const lista = vistas.get(o.clave) ?? [];
      lista.push({ tel, cid, o });
      vistas.set(o.clave, lista);
    }
  }
  const acumulado = new Map<string, Acum>();
  for (const [clave, lista] of vistas) {
    const mayor = lista.reduce((a, b) => (b.o.alto > a.o.alto ? b : a));
    const actual = lista.find((v) => v.tel === camaraPreferida.get(clave));
    const elegida = actual && mayor.o.alto <= CAMBIO_DE_CAMARA * actual.o.alto ? actual : mayor;
    camaraPreferida.set(clave, elegida.tel);
    const a: Acum = { x: elegida.o.x, y: elegida.o.y, peso: 1, id: elegida.o.id, camaras: new Set<string>(), altoMax: elegida.o.alto, camMejor: elegida.cid ?? "",
      t: elegida.o.t, origen: elegida.o.origen, porPose: elegida.o.porPose };
    for (const v of lista) {
      if (v.cid) a.camaras.add(v.cid);
    }
    acumulado.set(clave, a);
  }
  for (const clave of [...camaraPreferida.keys()]) if (!vistas.has(clave)) camaraPreferida.delete(clave);
  unirCercanas(acumulado, t);
  const personas: PersonaPlano[] = [];
  const lista: PersonaViva[] = [];
  const porZona = new Map<number, number>();
  for (const [clave, a] of acumulado) {
    const bruto: Punto = [a.x / a.peso, a.y / a.peso];
    const juicio = juzgarSalto(saltos.get(clave), bruto, t);
    saltos.set(clave, juicio.estado);
    const previo = suavizadas.get(clave);
    const color = a.id != null ? colorPersona(a.id) : "#8ba4bf";
    // Un salto de la ubicación: la persona queda donde estaba y no suma al recorrido, al calor ni a sus zonas.
    if (juicio.veredicto === "descarta") {
      const quieto = previo ?? juicio.estado.p;
      suavizadas.set(clave, quieto);
      personas.push({ id: a.id ?? -(personas.length + 1), x: quieto[0], y: quieto[1], color, etiqueta: a.id != null ? `G${a.id}` : "?", estado: "visto" });
      lista.push({ clave, id: a.id, camaras: [...a.camaras].sort() });
      continue;
    }
    // Cada medida nueva pasa por el filtro (la misma medida en la vuelta siguiente no cuenta dos veces). En un lugar nuevo
    // (confirmado, o al volver a verla lejos) empieza de nuevo ahí, sin deslizarse desde el anterior.
    const medida = { p: bruto, t: a.t, camara: a.origen, porPose: a.porPose };
    let filtro = filtros.get(clave);
    if (juicio.veredicto === "salta" || !filtro) filtro = filtrarUbicacion(undefined, medida);
    else if (filtro.medida !== a.t) filtro = filtrarUbicacion(filtro, medida);
    filtros.set(clave, filtro);
    const punto: Punto = [filtro.x, filtro.y];
    suavizadas.set(clave, punto);

    const rastro = rastros.get(clave) ?? { puntos: [], visto: t, color };
    const ultimo = rastro.puntos[rastro.puntos.length - 1];
    if (!ultimo || Math.hypot(punto[0] - ultimo[0], punto[1] - ultimo[1]) > 0.05) rastro.puntos.push(punto);
    if (rastro.puntos.length > PUNTOS_RASTRO) rastro.puntos.shift();
    rastro.visto = t;
    rastros.set(clave, rastro);

    // Al calor, como a las estadísticas, solo va quien tiene ID, y cada persona suma a lo más TOPE_CALOR_PERSONA_S por celda.
    if (grabando.value && a.id != null) {
      const [ci, cj] = [Math.floor(punto[0] / CELDA_CALOR), Math.floor(punto[1] / CELDA_CALOR)];
      const propia = `${a.id}|${ci},${cj}`;
      const suma = Math.min(dt, TOPE_CALOR_PERSONA_S - (aporteCalor.get(propia) ?? 0));
      if (suma > 0) {
        aporteCalor.set(propia, (aporteCalor.get(propia) ?? 0) + suma);
        const celda = celdas.get(`${ci},${cj}`) ?? { cx: ci * CELDA_CALOR, cy: cj * CELDA_CALOR, s: 0 };
        celda.s += suma;
        celdas.set(`${ci},${cj}`, celda);
      }
    }

    // Solo quien tiene ID global entra a las estadísticas: una caja sin ID puede ser un falso positivo pasajero.
    // Y solo mientras se graba una captura: antes de «Iniciar» el mapa muestra a la gente pero no acumula nada.
    if (a.id != null && grabando.value) {
      const nueva: HistoriaViva = { id: a.id, primera: t, ultima: t, camaras: new Set(), puntos: [], zonas: new Map(), secuencia: [], zonaActual: null, trazas: [] };
      const h = historia.get(a.id) ?? nueva;
      h.ultima = t;
      a.camaras.forEach((c) => h.camaras.add(c));
      const fin = h.puntos[h.puntos.length - 1];
      if (!fin || Math.hypot(punto[0] - fin[0], punto[1] - fin[1]) > 0.05) {
        h.puntos.push(punto);
        if (h.puntos.length > PUNTOS_HISTORIA) h.puntos.shift();
      }
      const ultimaTraza = h.trazas[h.trazas.length - 1];
      if (!ultimaTraza || t - ultimaTraza.t >= 1000 || Math.hypot(punto[0] - ultimaTraza.x, punto[1] - ultimaTraza.y) > 0.1) {
        h.trazas.push({ t, x: punto[0], y: punto[1], cam: a.camMejor || [...a.camaras][0] || "cam01" });
        if (h.trazas.length > MAX_TRAZAS) h.trazas.shift();
      }
      const contenidas = zonas.value.filter((z) => dentro(punto, z.points));
      for (const z of contenidas) {
        h.zonas.set(z.zone_id, (h.zonas.get(z.zone_id) ?? 0) + dt);
        porZona.set(z.zone_id, (porZona.get(z.zone_id) ?? 0) + 1);
      }
      const zona = contenidas[0]?.zone_id ?? null;
      if (zona !== h.zonaActual) {
        // Salir a donde no hay zona y volver a la misma no la repite (como en la Parte III).
        if (zona != null && zona !== h.secuencia[h.secuencia.length - 1]) h.secuencia.push(zona);
        h.zonaActual = zona;
      }
      historia.set(a.id, h);
    }

    personas.push({ id: a.id ?? -(personas.length + 1), x: punto[0], y: punto[1], color, etiqueta: a.id != null ? `G${a.id}` : "?", estado: "visto" });
    lista.push({ clave, id: a.id, camaras: [...a.camaras].sort() });
  }
  for (const [zona, n] of porZona) {
    const area = zonas.value.find((z) => z.zone_id === zona)?.area_m2 || 0;
    if (area > 0) densidadMax.set(zona, Math.max(densidadMax.get(zona) ?? 0, n / area));
  }
  for (const clave of [...suavizadas.keys()]) if (!acumulado.has(clave)) suavizadas.delete(clave);
  for (const clave of [...filtros.keys()]) if (!acumulado.has(clave)) filtros.delete(clave);
  for (const [clave, s] of [...saltos]) if (t - s.t > OLVIDAR_SALTO_MS) saltos.delete(clave);
  const recorridos: RecorridoPlano[] = [];
  // Grabando, el recorrido de cada persona queda en el mapa toda la captura (es lo que se guarda en Registros): el de quien
  // sigue a la vista, marcado; el de quien ya no se ve, como recorrido. Sin grabar, solo el rastro de los últimos segundos.
  const conHistoria = new Set<string>();
  if (grabando.value) {
    const recientes = [...historia.values()].filter((h) => h.puntos.length > 1).sort((a, b) => b.ultima - a.ultima).slice(0, MAX_RECORRIDOS_VIVO);
    for (const h of recientes) {
      const clave = `g${h.id}`;
      conHistoria.add(clave);
      for (const puntos of partirEnSaltos(h.puntos)) if (puntos.length > 1) recorridos.push({ id: clave, color: colorPersona(h.id), puntos, activo: acumulado.has(clave) });
    }
  }
  for (const [clave, r] of [...rastros]) {
    if (t - r.visto > RASTRO_MS) {
      rastros.delete(clave);
      continue;
    }
    if (conHistoria.has(clave)) continue;
    for (const puntos of partirEnSaltos(r.puntos)) if (puntos.length > 1) recorridos.push({ id: clave, color: r.color, puntos, activo: acumulado.has(clave) });
  }
  lista.sort((a, b) => (a.id ?? 1e9) - (b.id ?? 1e9));
  vivas.value = { personas, recorridos, lista };
  // El plano y Insights repintan todo lo acumulado: una vez por segundo basta.
  if (t - ultimoRepintado >= REPINTAR_MS) {
    ultimoRepintado = t;
    calor.value = [...celdas.values()].map((c) => [c.cx, c.cy, c.s]);
    historias.value = fotoHistorias();
    conteo.value = resumirConteo();
    for (const [clave, track] of [...tracksConteo]) if (t - track.visto > VIDA_TRACK_MS) tracksConteo.delete(clave);
  }
}

/** Borra todo lo acumulado (calor, rastros e historia) y empieza una sesión en vivo nueva. */
export function reiniciarVivo() {
  celdas.clear();
  aporteCalor.clear();
  historia.clear();
  memorizadas.clear();
  densidadMax.clear();
  rastros.clear();
  suavizadas.clear();
  saltos.clear();
  filtros.clear();
  camaraPreferida.clear();
  capturaDePrueba.value = false;
  uniones.clear();
  idsUnidos.clear();
  unidasAhora.value = 0;
  calor.value = [];
  historias.value = [];
  sinUbicar.value = 0;
  tracksConteo.clear();
  cruces.length = 0;
  conteo.value = resumirConteo();
  inicio.value = Date.now();
  sesionId = uuid();
  trazasGuardadas = 0;
}

/** Métricas de Insights sobre lo acumulado en vivo (el mismo cálculo que usa una captura guardada). */
const resumen = computed<ResumenVivo>(() => resumir(historias.value, zonas.value, densidadMax));

/** Personas que pasaron por la zona (o todas, sin zona). */
export function historiasDe(zonaId: number | null): HistoriaViva[] {
  return zonaId == null ? historias.value : historias.value.filter((h) => h.zonas.has(zonaId));
}

/** Entradas (personas que aparecen por primera vez) por intervalo de 10 s, de los últimos 12. */
export function entradasPorIntervalo(zonaId: number | null): { v: number; hora: string }[] {
  return entradasEntre(historiasDe(zonaId), inicio.value, ahora.value);
}

const ranuras = computed<RanuraVivo[]>(() => {
  void asignacionVersion.value;
  return camarasVivo.value.map((camara, i) => {
    const telefono = telefonos.value.find((t) => asignacion.get(t.id) === i);
    const cuadro = telefono ? cuadros.get(telefono.id) : undefined;
    const vigente = !!cuadro && ahora.value - cuadro.llegada < VIGENCIA_MS;
    const contado = conteo.value.find((c) => c.camara === camara);
    return {
      camara,
      telefono,
      estado: telefono ? servicio.value?.telefonos[telefono.id] : undefined,
      activa: vigente,
      personas: vigente && cuadro ? cuadro.observaciones.length : 0,
      // El modelo no reconoce lo que ve (no apunta al patio): no se ubica en el plano (ver alDetecciones).
      sinCalibracion: !!telefono && vigente && !ubicados.value.has(telefono.id) && !enZonaGrabada(),
      suben: contado?.sube.total ?? 0,
      regresan: contado?.regresa.total ?? 0,
    };
  });
});
/** Teléfonos conectados que no alcanzaron cámara (en vivo hay dos o tres, ver camarasVivo). */
const sobrantes = computed(() => {
  void asignacionVersion.value;
  return telefonos.value.filter((t) => !asignacion.has(t.id));
});
const servicioActivo = computed(() => ahora.value - ultimoServicio.value < 6000 && servicio.value?.estado !== "detenido");

/** Se está grabando una captura: solo entonces se acumulan el mapa de calor y las estadísticas, y se guardan al terminar. */
export const grabando = ref(false);
export const guardando = ref(false);
export const mensajeGuardado = ref("");
/** Sube cada vez que una captura se guarda: las páginas recargan su lista de sesiones. */
export const capturasVersion = ref(0);

type Pendiente = { sitio: string; carga: CargaSesion };

/**
 * La captura en curso se alimentó de una fuente de prueba (un teléfono simulado): se ve en pantalla, pero no se guarda en la base.
 * Una vez vista una, la captura queda marcada aunque ese teléfono se desconecte.
 */
export const capturaDePrueba = ref(false);
/** ¿Se puede guardar la captura de ahora? Revisa los teléfonos que la alimentan en este momento y los que la marcaron antes. */
function seGuardaLaCaptura(): boolean {
  const alimentan = telefonos.value.filter((t) => asignacion.has(t.id));
  if (!puedeGuardarse(alimentan) && !capturaDePrueba.value) {
    capturaDePrueba.value = true;
    mensajeGuardado.value = MENSAJE_PRUEBA;
  }
  return puedeGuardarse(alimentan, capturaDePrueba.value);
}

/** Lo que cambió la captura (recorridos y personas memorizadas): si no cambió, no hace falta volver a guardarla. */
const totalTrazas = () => [...historia.values()].reduce((n, h) => n + h.trazas.length, 0) + 1_000_000 * memorizadas.size;

/** Foto de lo capturado hasta ahora, lista para enviar; null si todavía no hay personas con ID. */
function prepararCaptura(): Pendiente | null {
  const quien = sitio.value;
  if (!quien) return null;
  // Todo lo que se guarda (Terminar, Reiniciar, apagar el modo, el autoguardado) sale de aquí: una fuente de prueba no se guarda.
  if (!seGuardaLaCaptura()) {
    mensajeGuardado.value = MENSAJE_PRUEBA;
    return null;
  }
  // Las que tienen recorrido en el plano, y además las memorizadas que no se ubicaron (solo cuentan como personas).
  const personas: PersonaGuardable[] = [...historia.values()]
    .filter((h) => h.trazas.length)
    .map((h) => ({ id: h.id, primera: h.primera, ultima: h.ultima, trazas: h.trazas }));
  const conRecorrido = new Set(personas.map((p) => p.id));
  for (const [id, r] of memorizadas) {
    // Un ID que se unió a otro por posición es la misma persona: no se guarda como otra.
    if (idsUnidos.has(id) && conRecorrido.has(idsUnidos.get(id)!)) continue;
    if (!conRecorrido.has(id)) personas.push({ id, primera: r.primera, ultima: r.ultima, trazas: [], camaras: r.camaras.size });
  }
  if (!personas.length) return null;
  const hora = new Date(inicio.value).toLocaleString("es-PE", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  // En un sitio con más de una zona grabada la captura queda solo en la zona que se eligió al activar el en vivo (patio = «sitio»).
  const zona = claveVivo.value ?? undefined;
  const nombre = `${config.value?.site.name ?? quien} · en vivo${zonaVivo.value ? ` · ${zonaVivo.value}` : ""} · ${hora}`;
  const conteoDireccion = { linea: LINEA_CONTEO, camaras: resumirConteo() };
  return { sitio: quien, carga: construirSesion(personas, { sesionId, nombre, inicio: inicio.value, fin: Date.now(), conteoDireccion, zona }) };
}

/** Envía la captura como sesión LIVE del sitio: el backend reemplaza la anterior con el mismo identificador. */
async function enviarCaptura(p: Pendiente, automatico: boolean): Promise<boolean> {
  // Segunda llave, por si alguien prepara una captura por otro camino: nada de una fuente de prueba llega a la base.
  if (!seGuardaLaCaptura()) {
    mensajeGuardado.value = MENSAJE_PRUEBA;
    return false;
  }
  guardando.value = true;
  try {
    const r = await request<{ identities: number; points: number }>(`/api/v1/sites/${encodeURIComponent(p.sitio)}/sessions`, json("POST", p.carga));
    const hora = new Date().toLocaleTimeString("es-PE", { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
    mensajeGuardado.value = `${automatico ? "Guardada sola" : "Guardada"} ${hora}: ${r.identities} personas y ${r.points.toLocaleString()} puntos.`;
    capturasVersion.value++;
    return true;
  } catch (e) {
    mensajeGuardado.value = `No se pudo guardar: ${(e as Error).message}`;
    return false;
  } finally {
    guardando.value = false;
  }
}

/** «Iniciar captura»: desde ahora se registra la escena (calor, recorridos y estadísticas) hasta que se pulse Terminar. */
export function iniciarGrabacion() {
  if (!corriendo || grabando.value) return;
  reiniciarVivo();
  grabando.value = true;
  mensajeGuardado.value = "Grabando esta escena…";
  void olvidarGrabacionAnterior(); // la captura anterior ya quedó en Registros: el modelo empieza de cero
}

/** «Terminar»: se deja de registrar y recién ahora se guarda la captura (queda a la vista hasta la próxima). */
export async function terminarGrabacion(): Promise<boolean> {
  if (!grabando.value) return false;
  if (!seGuardaLaCaptura()) {
    grabando.value = false;
    mensajeGuardado.value = MENSAJE_PRUEBA;
    return false;
  }
  const p = prepararCaptura();
  grabando.value = false;
  if (!p) {
    mensajeGuardado.value = "No hubo personas con ID en esta captura: no se guardó nada.";
    return false;
  }
  trazasGuardadas = totalTrazas();
  return enviarCaptura(p, false);
}

/**
 * Reiniciar: si se está grabando, lo capturado queda guardado y empieza otra captura, con el modelo de cero (olvida a
 * las personas de la anterior); si no, solo se limpia el mapa.
 */
export function reiniciarCaptura() {
  const p = grabando.value ? prepararCaptura() : null;
  reiniciarVivo();
  if (p) {
    void (async () => {
      await enviarCaptura(p, false);
      await olvidarGrabacionAnterior();
    })();
  }
}

/**
 * Al apagar el modo en vivo: lo que se estaba grabando se guarda por última vez, el motor se detiene y, una vez
 * guardado, el modelo olvida a todas las personas (como «Olvidar a todos» en Teléfonos): al volver a prenderlo los IDs
 * empiezan en 1 y cada persona se identifica como nueva, sin arrastrar las de la captura anterior.
 */
function cerrarCaptura() {
  if (!corriendo) return;
  const p = grabando.value ? prepararCaptura() : null;
  grabando.value = false;
  detener();
  const apagado = !modoVivo.value;
  if (apagado) publicarEnVivo(false);
  void (async () => {
    if (p) await enviarCaptura(p, false);
    if (apagado) await olvidarAlApagar();
  })();
}

/**
 * Tras vaciar la memoria, lo que el modelo manda hasta notarlo (lo revisa cada 1 s) trae los IDs de la grabación anterior,
 * que después se reparten de nuevo desde 1: no se registra, o la persona 5 de antes y la 5 de ahora quedarían juntas.
 */
const ESPERA_OLVIDO_MS = 2_500;
let descartarHasta = 0;

/**
 * Empieza una grabación nueva: vacía la memoria de identidades del modelo (backend-vivo sube la época y el modelo, al
 * notarlo, olvida la sesión entera: personas, tramos y seguidores), así no arrastra las grabaciones anteriores
 * ni se va saturando.
 */
async function olvidarGrabacionAnterior() {
  descartarHasta = Infinity;
  try {
    const { borradas } = await apiVivo.olvidarTodas();
    if (borradas) mensajeGuardado.value = `Grabación nueva: el modelo olvidó a ${borradas} persona${borradas === 1 ? "" : "s"} de antes; los IDs empiezan en 1.`;
  } catch (e) {
    mensajeGuardado.value = `No se pudo vaciar la memoria del modelo (${(e as Error).message}): usa «Olvidar a todos» en Teléfonos.`;
  } finally {
    descartarHasta = Date.now() + ESPERA_OLVIDO_MS;
  }
}

async function olvidarAlApagar() {
  try {
    const { borradas } = await apiVivo.olvidarTodas();
    const aviso = `El modelo olvidó a ${borradas} persona${borradas === 1 ? "" : "s"}: al volver a prender En vivo, todos son nuevos.`;
    mensajeGuardado.value = mensajeGuardado.value ? `${mensajeGuardado.value} ${aviso}` : aviso;
  } catch (e) {
    const aviso = `El modelo no pudo olvidar a las personas (${(e as Error).message}): usa «Olvidar a todos» en Teléfonos.`;
    mensajeGuardado.value = mensajeGuardado.value ? `${mensajeGuardado.value} ${aviso}` : aviso;
  }
}

/**
 * Mientras se graba, la captura se guarda sola cada AUTOGUARDADO_MS con el mismo identificador (el backend la
 * reemplaza): así queda en Registros aunque nadie pulse «Terminar y guardar» o se cierre la página.
 */
function autoguardar(alSalir = false) {
  if (!grabando.value || totalTrazas() === trazasGuardadas) return;
  const p = prepararCaptura();
  if (!p) return;
  trazasGuardadas = totalTrazas();
  if (alSalir) {
    // La página se cierra: fetch con keepalive sigue aunque la pestaña ya no exista.
    void fetch(`/api/v1/sites/${encodeURIComponent(p.sitio)}/sessions`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(p.carga), keepalive: true,
    }).catch(() => undefined);
    return;
  }
  if (!guardando.value) void enviarCaptura(p, true);
}
window.addEventListener("pagehide", () => autoguardar(true));

function arrancar() {
  if (corriendo) return;
  corriendo = true;
  reiniciarVivo();
  // Cada sesión en vivo empieza de cero: lo de la anterior ya quedó en Registros (se guarda al apagar) y la memoria de
  // identidades del modelo se vacía, así los IDs empiezan en 1 y el modelo no compara con gente de otras sesiones. Una
  // recarga de la página con En vivo ya prendido no la vacía (sería a mitad de la sesión).
  if (empezarLimpio) {
    empezarLimpio = false;
    void olvidarGrabacionAnterior();
  }
  // La captura empieza sola: lo que se ve en vivo queda registrado (Terminar la corta e Iniciar empieza otra).
  grabando.value = true;
  mensajeGuardado.value = "Grabando esta escena…";
  sondeoGuardado = setInterval(() => autoguardar(), AUTOGUARDADO_MS);
  sondear();
  cargarConfig();
  sondeo = setInterval(sondear, 3000);
  sondeoConfig = setInterval(cargarConfig, 5000);
  ultimaVuelta = 0;
  reloj = setInterval(componer, REFRESCO_MS);
  cierraServicio = socketPersistente(`${RELEVO_VIVO}/telefonos/detections/watch`, false, (ev) => {
    try {
      servicio.value = JSON.parse(ev.data as string) as EstadoServicio;
      ultimoServicio.value = Date.now();
    } catch {
      return;
    }
  });
}

function detener() {
  if (!corriendo) return;
  corriendo = false;
  grabando.value = false;
  clearInterval(sondeo);
  clearInterval(reloj);
  clearInterval(sondeoConfig);
  clearInterval(sondeoGuardado);
  cierraServicio?.();
  cierraServicio = undefined;
  sincronizarSockets();
  cuadros.clear();
  reiniciarVivo();
  vivas.value = { personas: [], recorridos: [], lista: [] };
}

/** El sitio sobre el que se proyecta (lo fija el shell según la ruta; en Teléfonos y Videos se queda el último). */
export function usarSitioVivo(slug: string) {
  if (!slug || slug === sitio.value) return;
  // Lo capturado hasta ahora pertenece al sitio anterior: se guarda ahí antes de empezar de nuevo.
  const pendiente = corriendo && grabando.value ? prepararCaptura() : null;
  grabando.value = false;
  sitio.value = slug;
  config.value = undefined;
  ubicados.value = new Set();
  if (corriendo) {
    reiniciarVivo();
    cargarConfig();
    if (pendiente) void enviarCaptura(pendiente, true);
  }
}

// El motor corre mientras el modo en vivo esté activo y haya un sitio, sin importar en qué sección se esté.
watch(
  [modoVivo, sitio],
  ([activo, quien]) => {
    if (activo && quien) arrancar();
    else cerrarCaptura();
  },
  { immediate: true },
);

// Si se conecta un teléfono y el modelo empieza a procesarlo, la web pregunta qué zona se va a grabar: En vivo no se prende ni
// graba hasta que se elige (Cancelar no prende nada). Solo al pasar de ningún teléfono a alguno (si se cancela, no vuelve a
// preguntar mientras sigan los mismos) y no si se está mirando a propósito una captura (?sesion=).
// Se escucha solo con una sesión que puede abrir En vivo: en el login (o con un rol sin ese módulo) el relevo respondería 401
// o 403 y el navegador reintentaría cada 2 s.
let habiaTelefonos: boolean | null = null;
let cierraAvisoTelefonos: (() => void) | undefined;
watch(
  () => !!sesion.value && (!sesion.value.modulos || sesion.value.modulos.includes("en_vivo")),
  (puede) => {
    cierraAvisoTelefonos?.();
    cierraAvisoTelefonos = undefined;
    if (!puede) return;
    cierraAvisoTelefonos = socketPersistente(`${RELEVO_VIVO}/telefonos/detections/watch`, false, (ev) => {
      try {
        const e = JSON.parse(ev.data as string) as EstadoServicio;
        const hay = Object.values(e.telefonos ?? {}).some((t) => t.estado === "procesando");
        if (hay && !habiaTelefonos && !modoVivo.value && !location.search.includes("sesion=")) void pedirVivo(true);
        habiaTelefonos = hay;
      } catch {
        /* un mensaje que no es del servicio: se ignora */
      }
    });
  },
  { immediate: true },
);

/** Dónde se hace el en vivo: el nombre corto de una zona grabada («Patio», «Pasillo del Edificio D»). */
export type ZonaEnVivo = string;
const CLAVE_ZONA = "zona-vivo";
function leerZona(): ZonaEnVivo {
  try {
    return localStorage.getItem(CLAVE_ZONA) || "Patio";
  } catch {
    return "Patio";
  }
}
/** La zona que se eligió al activar el en vivo (se recuerda en el navegador). */
export const zonaElegida = ref<ZonaEnVivo>(leerZona());
/** Se está preguntando dónde se hace el en vivo (el aviso que sale al pulsar «Activar en vivo»). */
export const preguntandoZona = ref(false);
/** Las zonas que se pueden grabar en vivo (las del plano del sitio, menos las de SIN_EN_VIVO). */
export const zonasVivo = computed(() => zonasDelPlano(config.value?.plano?.capas).filter((z) => !SIN_EN_VIVO.has(z.nombre)));
/** La zona del en vivo (null en un sitio con una sola zona grabada), y su clave en el plano: «sitio» o el nombre de su capa. */
export const zonaVivo = computed(() => (config.value?.plano?.capas?.length ? (zonasVivo.value.find((z) => z.nombre === zonaElegida.value) ?? zonasVivo.value[0]).nombre : null));
export const claveVivo = computed(() => (zonaVivo.value ? zonasVivo.value.find((z) => z.nombre === zonaVivo.value)!.clave : null));
/** Las cámaras que toman los teléfonos en esta zona del en vivo: las que se ofrecen al unirse y, sin elegir, en el orden en que se conectan. */
export const camarasVivo = computed(() => (zonaVivo.value ? CAMARAS_POR_ZONA[zonaVivo.value] ?? CAMARAS_OTRA_ZONA : ["cam01", "cam02"]));

/**
 * Prender En vivo: si el sitio tiene más de una zona grabada, primero se pregunta cuál se va a grabar. `alEntrar`: lo pide un
 * teléfono que empezó a transmitir; sin zonas para elegir no prende nada (se prende con «Activar en vivo»).
 */
export async function pedirVivo(alEntrar = false) {
  if (modoVivo.value) return;
  if (!config.value) await cargarConfig(); // antes de prender, el plano aún no se había leído
  if (config.value?.plano?.capas?.length) preguntandoZona.value = true;
  else if (!alEntrar) fijarModoVivo(true);
}
/** El botón «Activar en vivo»: pregunta la zona (ver pedirVivo); apagarlo no pregunta nada. */
export async function alternarVivo() {
  if (modoVivo.value) return fijarModoVivo(false);
  return pedirVivo();
}
/** Se eligió la zona: se prende el en vivo ahí. */
export function elegirZonaVivo(z: ZonaEnVivo) {
  zonaElegida.value = z;
  try {
    localStorage.setItem(CLAVE_ZONA, z);
  } catch {
    /* sin localStorage la zona no se recuerda tras recargar */
  }
  preguntandoZona.value = false;
  asignacion.clear(); // los teléfonos vuelven a tomar cámara (la elegida o por orden) en las de esta zona
  asignacionVersion.value++;
  fijarModoVivo(true);
  if (corriendo) publicarEnVivo(true);
}

export const motorVivo = { mapa, config, zonas, ranuras, sobrantes, vivas, calor, historias, sinUbicar, conteo, resumen, servicioActivo, error, inicio, ahora };
