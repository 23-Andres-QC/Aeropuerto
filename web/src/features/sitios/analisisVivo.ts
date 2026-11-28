// Métricas de Insights calculadas en el navegador a partir de las personas de una captura en vivo: las mismas para lo
// que pasa ahora (el motor) y para una captura ya guardada (se reconstruyen desde su reproducción), de modo que las dos
// se vean igual que una sesión con Parte III. Módulo puro: sin Vue ni red.
import type { CapaPlano, Punto, Replay, Zona } from "./api";

/** Lo que hace falta saber de cada persona para las métricas. Los tiempos van en milisegundos. */
export type HistoriaBasica = {
  id: number;
  primera: number;
  ultima: number;
  /** Segundos que pasó dentro de cada zona (una zona dentro de otra cuenta en las dos). */
  zonas: Map<number, number>;
  /** Zonas por las que fue pasando (la más pequeña que la contiene), sin repetir seguidas. */
  secuencia: number[];
};

export type ResumenVivo = {
  personas: number;
  permanenciaMedia: number | null;
  permanenciaMediana: number | null;
  densidadMax: { valor: number; zona: string } | null;
  zonas: { id: number; nombre: string; visitantes: number; permanencia: number | null; densidad: number }[];
  rutas: { secuencia: string[]; zonas: number[]; frecuencia: number; porcentaje: number }[];
  flujos: { desde: number; hacia: number; desde_nombre: string; hacia_nombre: string; personas: number }[];
};

/** Hora del reloj (hh:mm:ss): un solo formateador, porque crear uno por llamada (toLocaleTimeString) es lento con cientos de filas. */
const RELOJ = new Intl.DateTimeFormat("es-PE", { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
export const horaReloj = (ms: number) => RELOJ.format(new Date(ms));

/** Lado de cada celda del calor, en metros. */
export const CELDA_CALOR = 0.5;
/**
 * Lo más que suma una persona a una celda del calor, en segundos: el calor dice por dónde pasó y dónde se detuvo la gente, y
 * alguien quieto toda la captura (o una caja que no se mueve) no apaga a todos los demás. Una sola persona quieta 25 s en una
 * celda dejaba al 98 % del calor de una captura del pasillo por debajo de un décimo del rojo.
 */
export const TOPE_CALOR_PERSONA_S = 8;
/** Ancho de cada intervalo de «Entradas por intervalo», en segundos. */
export const PASO_ENTRADAS_S = 10;

export function dentro([x, y]: Punto, pol: Punto[]) {
  let c = false;
  for (let i = 0, j = pol.length - 1; i < pol.length; j = i++) {
    const [xi, yi] = pol[i];
    const [xj, yj] = pol[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}

/** A qué zona grabada pertenece un punto del plano: la capa en cuyo piso cae o, si no cae en ninguna, el sitio (el patio). */
export function lugarDePunto(punto: Punto, capas: CapaPlano[] | null | undefined): string {
  return (capas ?? []).find((c) => c.piso_m.length > 2 && dentro(punto, c.piso_m))?.nombre ?? "sitio";
}

/** Desde esta parte de una zona en un lugar a nivel de la calle, la zona de un piso alto es una puerta de ese lugar. */
export const PARTE_PUERTA = 0.1;
const nivelDe = (lugar: string, capas: CapaPlano[]) => capas.find((c) => c.nombre === lugar)?.nivel || 1;

/** Qué parte de la zona (de 0 a 1) cae en cada lugar, por una grilla de 16 × 16 puntos sobre ella. */
function partesPorLugar(puntos: Punto[], capas: CapaPlano[]): Map<string, number> {
  const N = 16;
  const [xs, ys] = [puntos.map((p) => p[0]), puntos.map((p) => p[1])];
  const [x0, y0, ancho, alto] = [Math.min(...xs), Math.min(...ys), Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)];
  const cuenta = new Map<string, number>();
  let total = 0;
  for (let i = 0; i < N; i++) {
    for (let j = 0; j < N; j++) {
      const q: Punto = [x0 + ((i + 0.5) * ancho) / N, y0 + ((j + 0.5) * alto) / N];
      if (!dentro(q, puntos)) continue;
      total++;
      const lugar = lugarDePunto(q, capas);
      cuenta.set(lugar, (cuenta.get(lugar) ?? 0) + 1);
    }
  }
  return new Map([...cuenta].map(([lugar, n]) => [lugar, n / Math.max(1, total)]));
}

const lugaresGuardados = new WeakMap<object, { capas: CapaPlano[] | null | undefined; puntos: Punto[]; lugar: string }>();

/**
 * A qué zona grabada pertenece una zona: la de su centro. Pero la zona de un piso alto (una capa con `nivel` 2 o más) que sale a
 * un lugar a nivel de la calle es una puerta de ese lugar: la entrada al Edificio D va dentro del edificio, sobre el comedor del
 * 2.º piso, y es del pasillo que lo rodea.
 */
export function lugarDeZona(z: { points: Punto[] }, capas: CapaPlano[] | null | undefined): string {
  const n = z.points.length;
  if (!n) return "sitio";
  const guardado = lugaresGuardados.get(z);
  if (guardado && guardado.capas === capas && guardado.puntos === z.points) return guardado.lugar;
  let lugar = lugarDePunto([z.points.reduce((a, p) => a + p[0], 0) / n, z.points.reduce((a, p) => a + p[1], 0) / n], capas);
  if (capas?.length && nivelDe(lugar, capas) > 1) {
    let parte = PARTE_PUERTA;
    for (const [otro, f] of partesPorLugar(z.points, capas)) {
      if (nivelDe(otro, capas) <= 1 && f >= parte) [lugar, parte] = [otro, f];
    }
  }
  lugaresGuardados.set(z, { capas, puntos: z.points, lugar });
  return lugar;
}

/**
 * Las zonas de una zona grabada (`lugar`: «sitio» o el nombre de su capa); sin lugar o sin capas, todas. En el plano las zonas
 * grabadas pueden quedar una sobre otra: el comedor está en el 2.º piso del Edificio D y el pasillo pasa junto al edificio, así que
 * quien entra al edificio desde el pasillo no está en el comedor.
 */
export function zonasDelLugar<Z extends { points: Punto[] }>(zonas: Z[], lugar: string | null | undefined, capas: CapaPlano[] | null | undefined): Z[] {
  return lugar && capas?.length ? zonas.filter((z) => lugarDeZona(z, capas) === lugar) : zonas;
}

// --- Saltos de la ubicación -------------------------------------------------------------
// Sin reconocer la vista, la distancia a cada persona sale del alto de su caja: si la caja se achica un momento (piernas
// tapadas, otra persona delante) la persona «se va» decenas de metros y vuelve, y el recorrido la unía con una recta.
/** Un punto más lejos que esto del último bueno (más lo que se alcanza a caminar desde entonces) es un salto de la ubicación. */
export const SALTO_BASE_M = 2;
/** Lo más rápido que se mueve alguien en el plano; deja margen al temblor de la ubicación por el alto de la caja. */
export const VELOCIDAD_MAX_M_S = 4;
/** Si la persona sigue en el lugar nuevo este tiempo, el salto era cierto (lo de antes estaba mal) y se acepta. */
export const CONFIRMAR_SALTO_MS = 1500;
/** Entre dos puntos seguidos de un recorrido más lejos que esto no se traza línea. */
export const CORTE_RECORRIDO_M = 3;

/** Último punto bueno de una persona (t en ms) y, si apareció lejos, dónde y desde cuándo. */
export type EstadoSalto = { p: Punto; t: number; nuevo?: { p: Punto; desde: number } };

/**
 * Si el punto `p` en el instante `t` es la persona («sigue»), la persona en otro lugar sin unirla con el anterior («salta»:
 * volvió a verse lejos o confirmó el lugar nuevo) o un salto de la ubicación que se ignora («descarta»).
 */
export function juzgarSalto(estado: EstadoSalto | undefined, p: Punto, t: number): { veredicto: "sigue" | "salta" | "descarta"; estado: EstadoSalto } {
  if (!estado) return { veredicto: "sigue", estado: { p, t } };
  const d = Math.hypot(p[0] - estado.p[0], p[1] - estado.p[1]);
  if (d <= SALTO_BASE_M + (VELOCIDAD_MAX_M_S * Math.max(0, t - estado.t)) / 1000) return { veredicto: d > CORTE_RECORRIDO_M ? "salta" : "sigue", estado: { p, t } };
  const nuevo = estado.nuevo;
  const mismo = nuevo && Math.hypot(p[0] - nuevo.p[0], p[1] - nuevo.p[1]) <= SALTO_BASE_M + (VELOCIDAD_MAX_M_S * Math.max(0, t - nuevo.desde)) / 1000;
  if (mismo && t - nuevo.desde >= CONFIRMAR_SALTO_MS) return { veredicto: "salta", estado: { p, t } };
  return { veredicto: "descarta", estado: { ...estado, nuevo: mismo ? nuevo : { p, desde: t } } };
}

// --- Filtro de la ubicación (Kalman) ------------------------------------------------------
// La homografía lleva el pie de la caja al plano: un par de píxeles que tiembla el pie de un cuadro a otro son decímetros
// cerca de la cámara y metros lejos, y siempre a lo largo de la línea de vista. Sin filtrar, el 40 % de los pasos volvía
// atrás (zigzag). El filtro sigue a cada persona con su posición y su velocidad y le cree poco a lo que se mide a lo largo de
// la línea de vista (más cuanto más lejos) y mucho de costado: en las capturas del pasillo del 28/11 las vueltas atrás
// bajaron del 31 % al 9 % y el punto quedó más cerca de su recorrido real (0,18 m en vez de 0,21 m), sin atrasarse.
/** Error de lo medido a lo largo de la línea de vista (m): RUIDO_RADIAL_M + RUIDO_RADIAL_POR_M2 · distancia². */
export const RUIDO_RADIAL_M = 0.25;
export const RUIDO_RADIAL_POR_M2 = 0.0012;
/** Error de costado (m): RUIDO_LATERAL_M + RUIDO_LATERAL_POR_M · distancia. */
export const RUIDO_LATERAL_M = 0.12;
export const RUIDO_LATERAL_POR_M = 0.006;
/** Ubicada por el alto de su caja (el teléfono no reconoce la vista): la distancia tiene ~10 % de error. */
export const RUIDO_POSE_POR_M = 0.1;
/** Sin saber dónde está la cámara: el mismo error en toda dirección. */
export const RUIDO_SIN_CAMARA_M = 0.35;
/** Cuánto cambia de velocidad alguien que camina (m/s²) y lo más rápido que se le deja ir. */
export const ACELERACION_M_S2 = 1;
export const RAPIDEZ_MAX_M_S = 3;
/** Más que esto sin medirla y el filtro empieza de nuevo donde se la vuelve a ver. */
export const HUECO_FILTRO_MS = 2000;

/** Una medida de la posición: dónde, cuándo (ms) y desde dónde la vio la cámara (null: no se sabe). */
export type Medida = { p: Punto; t: number; camara?: Punto | null; porPose?: boolean };
/** Posición y velocidad de una persona, su covarianza (4 × 4 por filas), su instante y el de la última medida que usó. */
export type EstadoFiltro = { x: number; y: number; vx: number; vy: number; P: number[]; t: number; medida: number };

/** Covarianza del error de una medida: alargada en la línea de vista de su cámara ([xx, xy, yy]). */
export function ruidoDeMedida(m: Medida): [number, number, number] {
  const c = m.camara;
  const d = c ? Math.hypot(m.p[0] - c[0], m.p[1] - c[1]) : 0;
  if (!c || !(d > 0.01)) return [RUIDO_SIN_CAMARA_M ** 2, 0, RUIDO_SIN_CAMARA_M ** 2];
  const [ux, uy] = [(m.p[0] - c[0]) / d, (m.p[1] - c[1]) / d];
  const radial = RUIDO_RADIAL_M + Math.max(RUIDO_RADIAL_POR_M2 * d * d, m.porPose ? RUIDO_POSE_POR_M * d : 0);
  const lateral = RUIDO_LATERAL_M + RUIDO_LATERAL_POR_M * d;
  const [a, b] = [radial * radial, lateral * lateral];
  return [a * ux * ux + b * uy * uy, (a - b) * ux * uy, a * uy * uy + b * ux * ux];
}

/** Lleva el estado hasta la medida y la suma. Sin estado (o tras un hueco largo) empieza en la medida, quieta. */
export function filtrarUbicacion(estado: EstadoFiltro | undefined, m: Medida): EstadoFiltro {
  const [rxx, rxy, ryy] = ruidoDeMedida(m);
  if (!estado || m.t - estado.t > HUECO_FILTRO_MS) {
    return { x: m.p[0], y: m.p[1], vx: 0, vy: 0, P: [rxx, rxy, 0, 0, rxy, ryy, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], t: m.t, medida: m.t };
  }
  let { x, y, vx, vy } = estado;
  let P = estado.P;
  // Predicción con velocidad constante (dos teléfonos pueden mandar medidas apenas desordenadas: no se va hacia atrás).
  const dt = Math.max(0, m.t - estado.t) / 1000;
  if (dt > 0) {
    x += vx * dt;
    y += vy * dt;
    const F = [1, 0, dt, 0, 0, 1, 0, dt, 0, 0, 1, 0, 0, 0, 0, 1];
    const q = ACELERACION_M_S2 ** 2;
    const [a, b, c] = [(q * dt ** 4) / 4, (q * dt ** 3) / 2, q * dt * dt];
    const Q = [a, 0, b, 0, 0, a, 0, b, b, 0, c, 0, 0, b, 0, c];
    P = suma(producto(producto(F, P), traspuesta(F)), Q);
  }
  // Corrección: S = P[0:2,0:2] + R, K = P[:,0:2] · S⁻¹.
  const [sxx, sxy, syy] = [P[0] + rxx, P[1] + rxy, P[5] + ryy];
  const det = sxx * syy - sxy * sxy;
  if (!(det > 1e-12)) return { x, y, vx, vy, P, t: Math.max(estado.t, m.t), medida: m.t };
  const [ixx, ixy, iyy] = [syy / det, -sxy / det, sxx / det];
  const K: number[] = [];
  for (let i = 0; i < 4; i++) {
    const [p0, p1] = [P[i * 4], P[i * 4 + 1]];
    K.push(p0 * ixx + p1 * ixy, p0 * ixy + p1 * iyy);
  }
  const [ex, ey] = [m.p[0] - x, m.p[1] - y];
  x += K[0] * ex + K[1] * ey;
  y += K[2] * ex + K[3] * ey;
  vx += K[4] * ex + K[5] * ey;
  vy += K[6] * ex + K[7] * ey;
  const rapidez = Math.hypot(vx, vy);
  if (rapidez > RAPIDEZ_MAX_M_S) [vx, vy] = [(vx * RAPIDEZ_MAX_M_S) / rapidez, (vy * RAPIDEZ_MAX_M_S) / rapidez];
  // P = P − K · P[0:2,:]
  const nueva = [...P];
  for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) nueva[i * 4 + j] -= K[i * 2] * P[j] + K[i * 2 + 1] * P[4 + j];
  return { x, y, vx, vy, P: nueva, t: Math.max(estado.t, m.t), medida: m.t };
}

function producto(A: number[], B: number[]): number[] {
  const C = new Array<number>(16).fill(0);
  for (let i = 0; i < 4; i++) for (let k = 0; k < 4; k++) for (let j = 0; j < 4; j++) C[i * 4 + j] += A[i * 4 + k] * B[k * 4 + j];
  return C;
}
const traspuesta = (A: number[]) => A.map((_, n) => A[(n % 4) * 4 + Math.floor(n / 4)]);
const suma = (A: number[], B: number[]) => A.map((v, n) => v + B[n]);

// --- Cámara de cada teléfono en el en vivo ------------------------------------------------
/** 6 → «cam06». */
export const nombreCamara = (n: number) => `cam${String(n).padStart(2, "0")}`;

/**
 * A qué cámara de la zona (su índice en `camaras`) va cada teléfono. Primero los que dijeron qué cámara son (su número es
 * esa cámara: 6 = cam06; si no es de esta zona, no toman ninguna); después los demás por su número de ingreso (1 = la primera
 * de la zona), la que ya tenían o la primera libre.
 */
export function asignarCamaras(lista: { id: string; camara?: number; elegida?: boolean }[], camaras: string[], previa: Map<string, number>): Map<string, number> {
  const resultado = new Map<string, number>();
  const usadas = new Set<number>();
  const tomar = (id: string, i: number) => {
    if (i < 0 || i >= camaras.length || usadas.has(i) || resultado.has(id)) return false;
    resultado.set(id, i);
    usadas.add(i);
    return true;
  };
  for (const t of lista) if (t.elegida && t.camara) tomar(t.id, camaras.indexOf(nombreCamara(t.camara)));
  const sinElegir = lista.filter((t) => !t.elegida);
  for (const t of sinElegir) if (t.camara) tomar(t.id, t.camara - 1);
  for (const t of sinElegir) {
    if (resultado.has(t.id)) continue;
    if (!tomar(t.id, previa.get(t.id) ?? -1)) tomar(t.id, camaras.findIndex((_, i) => !usadas.has(i)));
  }
  return resultado;
}

/** Un recorrido en tramos: se corta donde dos puntos seguidos quedan a más de `corte` metros. */
export function partirEnSaltos(puntos: Punto[], corte = CORTE_RECORRIDO_M): Punto[][] {
  const tramos: Punto[][] = [];
  for (const p of puntos) {
    const actual = tramos[tramos.length - 1];
    const fin = actual?.[actual.length - 1];
    if (fin && Math.hypot(p[0] - fin[0], p[1] - fin[1]) <= corte) actual.push(p);
    else tramos.push([p]);
  }
  return tramos;
}

/**
 * Las zonas que contienen un punto, de la más pequeña a la más grande. Se calcula una vez por punto (al centímetro) y lista de
 * zonas: cada rango de la línea de tiempo vuelve a pasar por los mismos puntos, y el punto en polígono de cada punto contra cada
 * zona era lo que más demoraba Insights. La lista de zonas no debe cambiar en el lugar (se reemplaza al recargar el sitio).
 */
const zonasPorLista = new WeakMap<Zona[], { ordenadas: Zona[]; porPunto: Map<number, Zona[]>; conjuntos: Map<string, Zona[]> }>();
const MAX_PUNTOS_GUARDADOS = 400_000;
const NINGUNA: Zona[] = [];

export function zonasDelPunto(punto: Punto, zonas: Zona[]): Zona[] {
  let c = zonasPorLista.get(zonas);
  if (!c) {
    c = { ordenadas: [...zonas].sort((a, b) => a.area_m2 - b.area_m2), porPunto: new Map(), conjuntos: new Map() };
    zonasPorLista.set(zonas, c);
  }
  const [cx, cy] = [Math.round(punto[0] * 100), Math.round(punto[1] * 100)];
  // Clave numérica (más rápida que un texto) para puntos a menos de 50 km del origen del plano; los demás no se guardan.
  const clave = Math.abs(cx) < 5e6 && Math.abs(cy) < 5e6 ? (cx + 5e6) * 1e7 + (cy + 5e6) : null;
  const guardada = clave == null ? undefined : c.porPunto.get(clave);
  if (guardada) return guardada;
  const contenidas = c.ordenadas.filter((z) => dentro(punto, z.points));
  // Muchos puntos caen en las mismas zonas: comparten una sola lista.
  const id = contenidas.map((z) => z.zone_id).join(",");
  let conjunto = contenidas.length ? c.conjuntos.get(id) : NINGUNA;
  if (!conjunto) c.conjuntos.set(id, (conjunto = contenidas));
  if (clave != null) {
    if (c.porPunto.size >= MAX_PUNTOS_GUARDADOS) c.porPunto.clear();
    c.porPunto.set(clave, conjunto);
  }
  return conjunto;
}

const mediana = (xs: number[]) => {
  if (!xs.length) return null;
  const o = [...xs].sort((a, b) => a - b);
  return o.length % 2 ? o[(o.length - 1) / 2] : (o[o.length / 2 - 1] + o[o.length / 2]) / 2;
};

/** Métricas por zona, rutas y flujos a partir de las personas; `densidad` es la máxima (personas/m²) que vio cada zona. */
export function resumir(hs: HistoriaBasica[], zonas: { zone_id: number; name: string }[], densidad: Map<number, number>): ResumenVivo {
  const nombre = (id: number) => zonas.find((z) => z.zone_id === id)?.name ?? `Zona ${id}`;
  const visibles = hs.map((h) => (h.ultima - h.primera) / 1000);

  const porZona = zonas.map((z) => {
    const tiempos = hs.filter((h) => h.zonas.has(z.zone_id)).map((h) => h.zonas.get(z.zone_id) as number);
    return {
      id: z.zone_id,
      nombre: z.name,
      visitantes: tiempos.length,
      permanencia: tiempos.length ? tiempos.reduce((a, b) => a + b, 0) / tiempos.length : null,
      densidad: densidad.get(z.zone_id) ?? 0,
    };
  });
  const pico = porZona.reduce<{ valor: number; zona: string } | null>((m, z) => (z.densidad > (m?.valor ?? 0) ? { valor: z.densidad, zona: z.nombre } : m), null);

  // Rutas frecuentes: tramos seguidos de 2 a 4 zonas, contados una vez por persona (como la Parte III, que busca subtramos).
  const rutas = new Map<string, { zonas: number[]; frecuencia: number }>();
  const pares = new Map<string, Set<number>>();
  for (const h of hs) {
    const vistos = new Set<string>();
    for (let i = 0; i < h.secuencia.length; i++) {
      for (let largo = 2; largo <= 4 && i + largo <= h.secuencia.length; largo++) {
        const tramo = h.secuencia.slice(i, i + largo);
        const clave = tramo.join(">");
        if (vistos.has(clave)) continue;
        vistos.add(clave);
        const r = rutas.get(clave) ?? { zonas: tramo, frecuencia: 0 };
        r.frecuencia++;
        rutas.set(clave, r);
      }
    }
    for (let i = 1; i < h.secuencia.length; i++) {
      if (h.secuencia[i - 1] === h.secuencia[i]) continue;
      const par = `${h.secuencia[i - 1]}>${h.secuencia[i]}`;
      pares.set(par, (pares.get(par) ?? new Set<number>()).add(h.id));
    }
  }
  return {
    personas: hs.length,
    permanenciaMedia: visibles.length ? visibles.reduce((a, b) => a + b, 0) / visibles.length : null,
    permanenciaMediana: mediana(visibles),
    densidadMax: pico,
    zonas: porZona,
    rutas: [...rutas.values()]
      .filter((r) => r.frecuencia >= Math.min(2, Math.max(1, ...[...rutas.values()].map((o) => o.frecuencia))))
      .sort((a, b) => b.frecuencia - a.frecuencia || b.zonas.length - a.zonas.length)
      .slice(0, 12)
      .map((r) => ({ secuencia: r.zonas.map(nombre), zonas: r.zonas, frecuencia: r.frecuencia, porcentaje: (100 * r.frecuencia) / Math.max(1, hs.length) })),
    flujos: [...pares]
      .map(([par, quienes]) => {
        const [desde, hacia] = par.split(">").map(Number);
        return { desde, hacia, desde_nombre: nombre(desde), hacia_nombre: nombre(hacia), personas: quienes.size };
      })
      .sort((a, b) => b.personas - a.personas),
  };
}

/** Entradas (personas que aparecen por primera vez) por intervalo de PASO_ENTRADAS_S entre `inicio` y `fin`, los últimos `ultimos`. */
export function entradasPorIntervalo(hs: HistoriaBasica[], inicio: number, fin: number, ultimos = 12): { v: number; hora: string }[] {
  const paso = PASO_ENTRADAS_S * 1000;
  const total = Math.max(1, Math.floor((fin - inicio) / paso) + 1);
  const desde = Math.max(0, total - ultimos);
  const cuentas = new Array<number>(total - desde).fill(0);
  for (const h of hs) {
    const i = Math.floor((h.primera - inicio) / paso) - desde;
    if (i >= 0 && i < cuentas.length) cuentas[i]++;
  }
  return cuentas.map((v, i) => ({
    v,
    hora: horaReloj(inicio + (desde + i) * paso),
  }));
}

export type AnalisisGuardado = {
  historias: HistoriaBasica[];
  densidad: Map<number, number>;
  calor: [number, number, number][];
  inicio: number;
  fin: number;
};

/** Reconstruye las personas de una captura guardada desde su reproducción (una posición por paso de `paso_s`). */
export function desdeReplay(replay: Replay, inicio: number, zonas: Zona[]): AnalisisGuardado {
  const paso = replay.paso_s || 0.2;
  const celdas = new Map<string, [number, number, number]>();
  const ocupacion = new Map<number, Map<number, number>>();
  const historias: HistoriaBasica[] = [];

  for (const p of replay.personas) {
    const tiempos = new Map<number, number>();
    const secuencia: number[] = [];
    const propias = new Map<string, number>();
    p.k.forEach((k, i) => {
      const punto: Punto = [p.x[i], p.y[i]];
      const contenidas = zonasDelPunto(punto, zonas);
      for (const z of contenidas) {
        tiempos.set(z.zone_id, (tiempos.get(z.zone_id) ?? 0) + paso);
        const m = ocupacion.get(k) ?? new Map<number, number>();
        m.set(z.zone_id, (m.get(z.zone_id) ?? 0) + 1);
        ocupacion.set(k, m);
      }
      // Salir a donde no hay zona y volver a la misma no la repite (como en la Parte III).
      const zona = contenidas[0]?.zone_id;
      if (zona != null && zona !== secuencia[secuencia.length - 1]) secuencia.push(zona);
      const [ci, cj] = [Math.floor(punto[0] / CELDA_CALOR), Math.floor(punto[1] / CELDA_CALOR)];
      const clave = `${ci},${cj}`;
      const suma = Math.min(paso, TOPE_CALOR_PERSONA_S - (propias.get(clave) ?? 0));
      if (suma <= 0) return;
      propias.set(clave, (propias.get(clave) ?? 0) + suma);
      const celda = celdas.get(clave) ?? [ci * CELDA_CALOR, cj * CELDA_CALOR, 0];
      celda[2] += suma;
      celdas.set(clave, celda);
    });
    historias.push({
      id: p.numero,
      primera: inicio + p.inicio_s * 1000,
      ultima: inicio + p.fin_s * 1000,
      zonas: tiempos,
      secuencia,
    });
  }

  const densidad = new Map<number, number>();
  for (const porZona of ocupacion.values()) {
    for (const [zona, n] of porZona) {
      const area = zonas.find((z) => z.zone_id === zona)?.area_m2 || 0;
      if (area > 0) densidad.set(zona, Math.max(densidad.get(zona) ?? 0, n / area));
    }
  }
  return { historias, densidad, calor: [...celdas.values()], inicio, fin: inicio + replay.duracion_s * 1000 };
}

// --- Calor para dibujar --------------------------------------------------------------------------------------------------
const RADIO_CALOR = 2;
/**
 * Hace legible el calor: cada celda reparte su valor a las vecinas (una persona ocupa más que un punto, no un cuadrito suelto),
 * se comprime con potencia 0,7 y no se dibujan los halos tenues (lo que queda por debajo del 8 % del pico). Solo cambia el
 * dibujo; los datos no se tocan. Lo usan En vivo y Comportamiento de personas.
 */
export function realzarCalor(celdas: [number, number, number][], lado = CELDA_CALOR): [number, number, number][] {
  const peso = (d: number) => Math.exp(-(d * d) / (2 * 0.8 * 0.8));
  const salida = new Map<string, [number, number, number]>();
  for (const [x, y, n] of celdas) {
    const [ci, cj] = [Math.round(x / lado), Math.round(y / lado)];
    for (let a = -RADIO_CALOR; a <= RADIO_CALOR; a++) {
      for (let b = -RADIO_CALOR; b <= RADIO_CALOR; b++) {
        const clave = `${ci + a},${cj + b}`;
        const celda = salida.get(clave) ?? [(ci + a) * lado, (cj + b) * lado, 0];
        celda[2] += n * peso(Math.hypot(a, b));
        salida.set(clave, celda);
      }
    }
  }
  const comprimidas = [...salida.values()].map(([x, y, n]) => [x, y, n ** 0.7] as [number, number, number]);
  const pico = comprimidas.reduce((m, c) => Math.max(m, c[2]), 0);
  return comprimidas.filter((c) => c[2] >= pico * 0.08);
}

/**
 * El valor del rojo más intenso de un calor realzado: el percentil 98 de sus celdas (como en Tráfico por franja), así solo lo más
 * concurrido se pone rojo y un lugar solo no apaga a los demás. Con el 85 % del pico, el calor de una captura del pasillo quedaba
 * a la mitad de su celda típica (20 % de intensidad, frente a 29-38 %).
 */
export function topeCalor(celdas: [number, number, number][]): number {
  if (!celdas.length) return 1;
  const v = celdas.map((c) => c[2]).sort((a, b) => a - b);
  return Math.max(1e-6, v[Math.min(v.length - 1, Math.floor(0.98 * v.length))]);
}

