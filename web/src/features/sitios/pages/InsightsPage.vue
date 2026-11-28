<script setup lang="ts">
import { computed, nextTick, onMounted, ref, shallowRef, watch } from "vue";
import { useRoute } from "vue-router";
import { cantidad, colorPersona, segundos } from "../../../shared/format";
import { api, mapaDelSitio, tramos, type Analitica, type Config, type Insights, type Punto, type Recorrido, type Replay, type Sesion } from "../api";
import PlanoSitio, { type FlechaPlano, type PersonaPlano, type RecorridoPlano } from "../components/PlanoSitio.vue";
import { CELDA_CALOR, SESION_VIVO, capturasVersion, claveVivo, entradasPorIntervalo, fijarModoVivo, historiasDe, pedirVivo, mensajeGuardado, modoVivo, motorVivo as vivo, type ConteoCamara, type CuentaSentido } from "../enVivo";
import ContrasteSesiones from "../components/ContrasteSesiones.vue";
import TraficoSitio from "../components/TraficoSitio.vue";
import LineaTiempo from "../components/LineaTiempo.vue";
import { COLORES, LETRAS, duracionDe, hora, nombreRango, recortar, recortarVarios, type Rango } from "../lineaTiempo";
import { desdeReplay, entradasPorIntervalo as entradasEntre, partirEnSaltos, realzarCalor, resumir, topeCalor, zonasDelLugar, type HistoriaBasica, type ResumenVivo } from "../analisisVivo";
import { useSitios } from "../useSitios";
import { perfil } from "../../cuentas/api";
import { cargarPermisoExportar, puedeExportar, textoPermisoExportar } from "../../cuentas/permisos";
import { aBase64, aCsv, aPdfPagina, descargar, type TablaReporte } from "../reporte";
import type { VistaGuardada } from "../vistaPlano";

const route = useRoute();
const { slug } = useSitios();
// El sitio, el tablero y la reproducción solo se leen y se reemplazan enteros: van en shallowRef para que Vue no envuelva cada
// posición de cada persona. Con ref, cada lectura de un punto pasaba por un proxy y marcar un rango tardaba de 3 a 6 s.
const config = shallowRef<Config>();
const sesiones = ref<Sesion[]>([]);
const sesionId = ref("");
const zonaId = ref<number | null>(null);
const datos = shallowRef<Insights>();
const analitica = shallowRef<Analitica | null>(null);
const replay = shallowRef<Replay>();
const error = ref("");
const cargando = ref(true);
const capaCalor = ref<"ocupacion" | "visitantes">("ocupacion");
const vistaPlanos = ref<VistaGuardada | null>(null);
const verFlujos = ref(true);
const guardadasVivo = computed(() => sesiones.value.filter((s) => s.kind === "LIVE"));
const deVideos = computed(() => sesiones.value.filter((s) => s.kind === "VIDEO"));

/** Rangos de tiempo elegidos en la línea de tiempo: con alguno, todo el tablero (y sus reportes) muestra solo esos tramos. */
const rangos = ref<Rango[]>([]);
const conRangos = computed(() => !modoVivo.value && rangos.value.length > 0);
/**
 * Reproducción (▶ de la línea de tiempo): el tablero muestra lo que pasó hasta `instante`, en segundos desde el inicio (null: la
 * sesión entera). Con rangos, cada uno llega hasta el instante; los que aún no empiezan quedan vacíos y conservan su letra y color.
 */
const instante = ref<number | null>(null);
const enReproduccion = computed(() => !modoVivo.value && instante.value != null && !!replay.value);
const rangosVista = computed(() =>
  enReproduccion.value ? rangos.value.map((o) => ({ desde: o.desde, hasta: Math.max(o.desde, Math.min(o.hasta, instante.value!)) })) : rangos.value,
);
const recortada = computed(() => conRangos.value || enReproduccion.value);
const replayVista = computed(() => {
  const r = replay.value;
  if (!r || !recortada.value) return r;
  return conRangos.value ? recortarVarios(r, rangosVista.value) : recortar(r, { desde: 0, hasta: instante.value! });
});

/**
 * Una captura en vivo guardada no pasa por la Parte III: sus métricas se calculan aquí desde su reproducción para que se vea
 * con el mismo tablero que lo grabado. Si ya se corrió la Parte III sobre ella, manda la Parte III. Con rangos elegidos o al
 * reproducir, las de cualquier sesión se calculan así, sobre esos tramos o hasta ese instante.
 */
const analisisGuardado = computed(() => {
  const s = sesion.value;
  if (modoVivo.value || !s || !replayVista.value) return null;
  if (!recortada.value && (s.kind !== "LIVE" || analitica.value)) return null;
  const a = desdeReplay(replayVista.value, new Date(s.recording_start).getTime(), zonas.value);
  return { ...a, resumen: resumir(a.historias, zonas.value, a.densidad) };
});

type Analisis = {
  resumen: ResumenVivo;
  historias: (zona: number | null) => HistoriaBasica[];
  entradas: (zona: number | null) => { v: number; hora: string }[];
  calor: [number, number, number][];
  celda: number;
};
/** Métricas calculadas en el navegador: lo que pasa ahora (el motor) o una captura guardada; null con una sesión de la Parte III. */
const analisis = computed<Analisis | null>(() => {
  if (modoVivo.value) return { resumen: vivo.resumen.value, historias: historiasDe, entradas: entradasPorIntervalo, calor: vivo.calor.value, celda: CELDA_CALOR };
  const g = analisisGuardado.value;
  if (!g) return null;
  const de = (zona: number | null) => (zona == null ? g.historias : g.historias.filter((h) => h.zonas.has(zona)));
  // Con rangos, las entradas van del inicio del primero al fin del último; al reproducir, de toda la sesión (se van llenando).
  const [desde, hasta] = conRangos.value
    ? [g.inicio + 1000 * Math.min(...rangos.value.map((o) => o.desde)), g.inicio + 1000 * Math.max(...rangos.value.map((o) => o.hasta))]
    : enReproduccion.value
      ? [g.inicio, g.inicio + 1000 * duracionDe(replay.value!)]
      : [g.inicio, g.fin];
  const cuantas = conRangos.value ? 60 : 12;
  return { resumen: g.resumen, historias: de, entradas: (zona) => entradasEntre(de(zona), desde, hasta, cuantas), calor: g.calor, celda: CELDA_CALOR };
});
const grabadas = computed(() => sesiones.value.filter((s) => s.kind === "BUILD"));

// «En vivo» es un modo de todo el sistema: aquí Insights se calcula sobre lo que ven los teléfonos ahora mismo.
// «Guardado en vivo» agrupa las capturas que el modo en vivo fue guardando; mientras no haya ninguna, queda un aviso en su lugar.
const SESION_SIN_CAPTURAS = "__sin_capturas__";
const vistaSinCapturas = ref(false);
const valorSesion = computed({
  get: () => (modoVivo.value ? SESION_VIVO : vistaSinCapturas.value ? SESION_SIN_CAPTURAS : sesionId.value),
  set: (v: string) => {
    vistaSinCapturas.value = v === SESION_SIN_CAPTURAS;
    if (v === SESION_VIVO) {
      void pedirVivo();
      return;
    }
    fijarModoVivo(false);
    if (v !== SESION_SIN_CAPTURAS) sesionId.value = v;
  },
});

const mapa = computed(() => mapaDelSitio(config.value));
const sesion = computed(() => sesiones.value.find((s) => s.session_id === sesionId.value));
/**
 * Los mapas van solos al lugar de lo que se mira (y solo lo dibujan): en vivo, la zona que se graba; una captura o un video, la
 * zona grabada que declara (`zona`; sin ella, el patio). Un sitio sin zonas grabadas se ve entero.
 */
const lugarMapas = computed(() => {
  if (!mapa.value?.capas?.length) return null;
  if (modoVivo.value) return claveVivo.value;
  const zona = sesion.value?.summary?.zona;
  return typeof zona === "string" ? zona : "sitio";
});
const r = computed(() => datos.value?.resumen);
const p3 = computed(() => analitica.value?.results);
const comando = computed(() => `python "Modelo/Insights Modelo/insights_historicos.py" --sitio ${slug.value}`);

// --- Filtro de zona ------------------------------------------------------------
/** Las zonas del lugar de lo que se mira: una captura del pasillo del Edificio D no cuenta las del comedor (el 2.º piso del edificio). */
const zonas = computed(() => zonasDelLugar(config.value?.zones ?? [], lugarMapas.value, mapa.value?.capas));
const idsLugar = computed(() => new Set(zonas.value.map((z) => z.zone_id)));
// Una zona elegida que no es de este lugar (se eligió con otra sesión) deja de filtrar.
watch(idsLugar, (ids) => {
  if (zonaId.value != null && !ids.has(zonaId.value)) zonaId.value = null;
});
const zonaSel = computed(() => zonas.value.find((z) => z.zone_id === zonaId.value) ?? null);
const mz = computed(() => (zonaId.value == null ? null : (p3.value?.zonas.find((z) => z.zone_id === zonaId.value) ?? null)));
const localSel = computed(() => {
  const id = zonaSel.value?.local_id;
  return id == null ? null : (p3.value?.locales.find((l) => l.local_id === id) ?? null);
});
const serie = computed(() => {
  const s = p3.value?.series;
  if (!s) return null;
  return zonaId.value == null ? s.total : (s.zonas[String(zonaId.value)] ?? null);
});
const alcance = computed(() => zonaSel.value?.name ?? "Todas las zonas");

function elegirZona(id: number) {
  zonaId.value = zonaId.value === id ? null : id;
}

// --- Métricas --------------------------------------------------------------------
const suma = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const sumaSeries = (series: (number | null)[][]) =>
  series.length ? series[0].map((_, i) => series.reduce((a, s) => a + (s[i] ?? 0), 0)) : undefined;

/** Visitas y exposición: de todos los locales o del local al que pertenece la zona elegida. */
function serieDeLocales(clave: "visitas" | "exposicion") {
  const s = p3.value?.series;
  if (!s) return undefined;
  if (zonaId.value == null) return s.total[clave];
  if (!localSel.value) return undefined;
  const ids = zonas.value.filter((z) => z.local_id === localSel.value!.local_id).map((z) => String(z.zone_id));
  return sumaSeries(ids.map((id) => s.zonas[id]?.[clave] ?? []).filter((a) => a.length));
}

const totalLocales = computed(() => {
  const ls = p3.value?.locales ?? [];
  return { visitas: suma(ls.map((l) => l.visitas)), exposicion: suma(ls.map((l) => l.exposicion)), captados: suma(ls.map((l) => l.captados)) };
});
const zonaPico = computed(() => (p3.value?.zonas ?? []).filter((z) => idsLugar.value.has(z.zone_id)).sort((a, b) => b.densidad_max - a.densidad_max)[0]);

type Tarjeta = { titulo: string; valor: string; detalle: string; serie?: (number | null)[] };
const tarjetas = computed<Tarjeta[]>(() => {
  if (analisis.value) return tarjetasVivo.value;
  const res = r.value;
  const a = p3.value;
  const conLocales = !!a?.locales.length;
  const enZona = zonaId.value != null;
  const l = localSel.value;
  const z = mz.value;
  const tasa = enZona ? (l?.tasa_captacion ?? null) : totalLocales.value.exposicion ? (100 * totalLocales.value.captados) / totalLocales.value.exposicion : null;
  const serieCaptacion = !a?.series ? undefined : enZona ? (l ? a.series.locales[String(l.local_id)]?.captacion : undefined) : a.series.total.captacion;
  const n = (v: number | null | undefined) => (v == null ? "—" : v.toLocaleString());
  return [
    {
      titulo: "Personas",
      valor: n(enZona ? z?.visitantes : res?.personas),
      detalle: res ? (enZona ? `de ${res.personas} en la sesión` : "en la sesión") : "sin sesión",
      serie: serie.value?.personas,
    },
    {
      titulo: "Visitas",
      valor: n(enZona ? l?.visitas : conLocales ? totalLocales.value.visitas : null),
      detalle: enZona ? (l ? l.nombre : "zona sin local") : cantidad(a?.locales.length ?? 0, "local", "locales"),
      serie: serieDeLocales("visitas"),
    },
    {
      titulo: "Exposición",
      valor: n(enZona ? l?.exposicion : conLocales ? totalLocales.value.exposicion : null),
      detalle: "pasan por el frente",
      serie: serieDeLocales("exposicion"),
    },
    {
      titulo: "Permanencia",
      valor: enZona ? segundos(z?.permanencia_media_s) : segundos(res?.permanencia.media_s),
      detalle: `mediana ${enZona ? segundos(z?.permanencia_mediana_s) : segundos(res?.permanencia.mediana_s)}`,
      serie: enZona ? serie.value?.permanencia_s : undefined,
    },
    {
      titulo: "Captación",
      valor: tasa == null ? "—" : `${tasa.toFixed(0)} %`,
      detalle: expuestos(enZona ? l : conLocales ? totalLocales.value : null, enZona ? "zona sin local" : "sin locales"),
      serie: serieCaptacion,
    },
    {
      titulo: "Densidad máxima",
      valor: enZona ? (z ? z.densidad_max.toFixed(2) : "—") : zonaPico.value ? zonaPico.value.densidad_max.toFixed(2) : "—",
      detalle: enZona || !zonaPico.value ? "personas / m²" : `personas / m² · ${zonaPico.value.nombre}`,
      serie: serie.value?.densidad,
    },
  ];
});

/** Las mismas seis tarjetas, sobre lo acumulado en vivo. Visitas, exposición y captación salen de las zonas de cada local. */
const tarjetasVivo = computed<Tarjeta[]>(() => {
  const a = analisis.value;
  if (!a) return [];
  const res = a.resumen;
  const enZona = zonaId.value != null;
  const z = enZona ? (res.zonas.find((o) => o.id === zonaId.value) ?? null) : null;
  const hs = a.historias(zonaId.value);
  const tiene = (h: (typeof hs)[number], tipo: string) => zonas.value.some((o) => o.zone_type === tipo && h.zonas.has(o.zone_id));
  const hayLocales = zonas.value.some((o) => o.zone_type === "INTERIOR" || o.zone_type === "FRONTAGE");
  const expuestos = hs.filter((h) => tiene(h, "FRONTAGE"));
  const entraron = hs.filter((h) => tiene(h, "INTERIOR"));
  const captados = expuestos.filter((h) => tiene(h, "INTERIOR"));
  const permanencia = enZona ? (z?.permanencia ?? null) : res.permanenciaMedia;
  const pico = enZona ? (z?.densidad ?? 0) : (res.densidadMax?.valor ?? 0);
  return [
    {
      titulo: "Personas",
      valor: hs.length.toLocaleString(),
      detalle: conRangos.value
        ? `de ${sesion.value?.identities ?? "—"} en la sesión`
        : enReproduccion.value
          ? `hasta las ${hora(inicioSesion.value, instante.value!)}`
          : enZona
          ? `de ${res.personas} en vivo`
          : modoVivo.value
            ? "en vivo"
            : "en la captura",
    },
    { titulo: "Visitas", valor: hayLocales ? entraron.length.toLocaleString() : "—", detalle: hayLocales ? "entraron a un local" : "sin locales" },
    { titulo: "Exposición", valor: hayLocales ? expuestos.length.toLocaleString() : "—", detalle: "pasan por el frente" },
    {
      titulo: "Permanencia",
      valor: segundos(permanencia),
      detalle: enZona ? "tiempo en la zona" : `mediana ${segundos(res.permanenciaMediana)}`,
    },
    {
      titulo: "Captación",
      valor: expuestos.length ? `${((100 * captados.length) / expuestos.length).toFixed(0)} %` : "—",
      detalle: expuestos.length ? `${captados.length} de ${expuestos.length} expuestos` : "sin expuestos",
    },
    {
      titulo: "Densidad máxima",
      valor: pico ? pico.toFixed(2) : "—",
      detalle: enZona || !res.densidadMax ? "personas / m²" : `personas / m² · ${res.densidadMax.zona}`,
    },
  ];
});

function expuestos(m: { captados: number; exposicion: number } | null | undefined, sinLocal: string) {
  if (!m) return sinLocal;
  return m.exposicion ? `${m.captados} de ${m.exposicion} expuestos` : "sin expuestos";
}

/** Una tarjeta sin dato ("—" o "0") se atenúa para que no compita con las que sí tienen. */
const esVacio = (valor: string) => valor === "—" || /^0([.,]0+)?( [%a-z]+)?$/i.test(valor.trim());

function sparkline(valores: (number | null)[] | undefined, w = 72, h = 22, pad = 2) {
  if (!valores || valores.length < 2) return "";
  const nums = valores.filter((v): v is number => v != null);
  if (nums.length < 2) return "";
  const min = Math.min(...nums);
  const max = Math.max(...nums, min + 1e-6);
  const paso = (w - pad * 2) / (valores.length - 1);
  return valores
    .flatMap((v, i) => (v == null ? [] : [`${(pad + i * paso).toFixed(1)},${(h - pad - ((v - min) / (max - min)) * (h - pad * 2)).toFixed(1)}`]))
    .join(" ");
}

/**
 * Conteo por sentido (para validar el modelo): en vivo, lo de ahora; en una captura guardada, lo que se guardó con ella
 * (summary.conteo_direccion). Una fila por cámara y sentido, más el total.
 */
const conteoSentido = computed<ConteoCamara[] | null>(() => {
  if (modoVivo.value) return vivo.conteo.value;
  const guardado = (sesion.value?.summary as { conteo_direccion?: { camaras?: ConteoCamara[] } } | null | undefined)?.conteo_direccion?.camaras;
  return Array.isArray(guardado) ? guardado : null;
});
type FilaConteo = { camara: string; sentido: string; c: CuentaSentido };
const filasConteo = computed<FilaConteo[]>(() => {
  const camaras = conteoSentido.value ?? [];
  const suma = (k: "sube" | "regresa"): CuentaSentido => {
    const t: CuentaSentido = { total: 0, conId: 0, sinId: 0 };
    for (const cam of camaras) for (const clave of Object.keys(t) as (keyof CuentaSentido)[]) t[clave] += cam[k][clave] ?? 0;
    return t;
  };
  const filas: FilaConteo[] = [];
  for (const cam of [...camaras.map((c) => ({ camara: c.camara, sube: c.sube, regresa: c.regresa })), ...(camaras.length > 1 ? [{ camara: "Total", sube: suma("sube"), regresa: suma("regresa") }] : [])]) {
    filas.push({ camara: cam.camara, sentido: "↑ Suben", c: cam.sube });
    filas.push({ camara: cam.camara, sentido: "↓ Regresan", c: cam.regresa });
  }
  return filas;
});

// --- Entradas por intervalo --------------------------------------------------
const barras = computed(() => {
  if (analisis.value) {
    const e = analisis.value.entradas(zonaId.value);
    const max = Math.max(1, ...e.map((b) => b.v));
    const cada = Math.ceil(e.length / 7);
    return e.map((b, i) => ({ v: b.v, alto: b.v ? 6 + (74 * b.v) / max : 3, hora: b.hora, rotulo: i % cada === 0 }));
  }
  const s = p3.value?.series;
  const valores = serie.value?.entradas;
  if (!s || !valores?.length || !sesion.value) return [];
  const inicio = new Date(sesion.value.recording_start).getTime();
  const max = Math.max(1, ...valores);
  const formato: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit", hourCycle: "h23", ...(s.paso_s < 60 ? { second: "2-digit" } : {}) };
  const cada = Math.ceil(valores.length / 7);
  return valores.map((v, i) => ({
    v,
    alto: v ? 6 + (74 * v) / max : 3,
    hora: new Date(inicio + i * s.paso_s * 1000).toLocaleTimeString("es-PE", formato),
    rotulo: i % cada === 0,
  }));
});

// --- Mapas --------------------------------------------------------------------------
function dentro([x, y]: Punto, pol: Punto[]) {
  let c = false;
  for (let i = 0, j = pol.length - 1; i < pol.length; j = i++) {
    const [xi, yi] = pol[i];
    const [xj, yj] = pol[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}

const enZonaElegida = (p: Recorrido) => !zonaSel.value || p.x.some((x, i) => dentro([x, p.y[i]], zonaSel.value!.points));
const personasMapa = computed(() => (replayVista.value?.personas ?? []).filter(enZonaElegida));

/** Con rangos, qué muestran los mapas: todos (cada recorrido del color de su rango) o uno solo. */
const rangoMapa = ref<number | null>(null);
watch(
  () => rangos.value.length,
  (n) => {
    if (rangoMapa.value != null && rangoMapa.value >= n) rangoMapa.value = null;
  },
);
/** Las personas de cada rango (en la zona elegida). */
const personasPorRango = computed(() =>
  conRangos.value && replay.value ? rangosVista.value.map((o) => recortar(replay.value!, o).personas.filter(enZonaElegida)) : [],
);

// Un trazo por tramo continuo: no se une a una persona a través de un hueco en el que no se la vio.
const trazos = (p: Recorrido, color: string) =>
  tramos(p, replay.value?.paso_s ?? 0.2)
    .filter((puntos) => puntos.length > 1)
    .map((puntos) => ({ id: p.numero, color, puntos }));

/** Lo que muestran los mapas para un caso con rangos: todos (`sel` null, cada rango con su color) o uno solo. */
function casoMapa(sel: number | null) {
  const elegidos = personasPorRango.value.flatMap((ps, i) => (sel == null || sel === i ? [{ i, ps }] : []));
  return {
    recorridos: elegidos.flatMap(({ i, ps }) => ps.flatMap((p) => trazos(p, COLORES[i]))),
    personas: new Set(elegidos.flatMap(({ ps }) => ps.map((p) => p.numero))).size,
    calor: sel == null ? (analisis.value?.calor ?? []) : desdeReplay(recortar(replay.value!, rangosVista.value[sel]), 0, zonas.value).calor,
  };
}
const casoActual = computed(() => (conRangos.value && replay.value ? casoMapa(rangoMapa.value) : null));

const recorridos = computed<RecorridoPlano[]>(() => {
  if (modoVivo.value)
    return historiasDe(zonaId.value).flatMap((h) =>
      partirEnSaltos(h.puntos)
        .filter((puntos) => puntos.length > 1)
        .map((puntos) => ({ id: h.id, color: colorPersona(h.id), puntos })),
    );
  if (casoActual.value) return casoActual.value.recorridos;
  return personasMapa.value.flatMap((p) => trazos(p, colorPersona(p.numero)));
});

/** Al reproducir, quién está a la vista en el instante: su último punto, si se lo vio hace menos de 1 s. */
const personasAhora = computed<PersonaPlano[]>(() => {
  const r = replay.value;
  if (!enReproduccion.value || !r) return [];
  const paso = r.paso_s || 0.2;
  const k = instante.value! / paso;
  return personasMapa.value.flatMap((p) => {
    const i = p.k.length - 1;
    if (i < 0 || k - p.k[i] > 1 / paso) return [];
    return [{ id: p.numero, x: p.x[i], y: p.y[i], color: colorPersona(p.numero), etiqueta: `G${p.numero}`, estado: "visto" as const }];
  });
});

const nRecorridos = computed(() =>
  modoVivo.value ? new Set(recorridos.value.map((r) => r.id)).size : casoActual.value ? casoActual.value.personas : personasMapa.value.length,
);

/** En el PDF con rangos, los mapas van una vez por caso: todos los rangos y cada uno por separado. */
const mapasPdf = ref(false);
const casosPdf = computed(() =>
  mapasPdf.value && conRangos.value && replay.value
    ? [null, ...rangos.value.map((_, i) => i)].map((sel) => {
        const caso = casoMapa(sel);
        const calor = realzarCalor(caso.calor);
        return { sel, titulo: sel == null ? "Todos los rangos" : nombreRango(inicioSesion.value, rangos.value[sel], sel), ...caso, calor, tope: topeCalor(calor) };
      })
    : [],
);

const celdasKDE = computed<[number, number, number][]>(() => {
  if (casoActual.value) return casoActual.value.calor;
  if (analisis.value) return analisis.value.calor;
  const k = p3.value?.kde;
  if (!k) return datos.value?.calor.celdas ?? [];
  const valores = capaCalor.value === "ocupacion" ? k.ocupacion : k.visitantes;
  const max = Math.max(...valores, 0);
  const celdas: [number, number, number][] = [];
  valores.forEach((v, i) => {
    if (v <= max * 0.02) return;
    celdas.push([k.origen[0] + (i % k.columnas) * k.celda_m, k.origen[1] + Math.floor(i / k.columnas) * k.celda_m, v]);
  });
  return celdas;
});

/** El calor que se calcula aquí (en vivo, una captura, rangos o la reproducción) se dibuja realzado, igual que en En vivo; el de la Parte III ya viene suavizado. */
const calorRealzado = computed(() => (casoActual.value || analisis.value ? realzarCalor(celdasKDE.value) : null));

const centroZona = (id: number): Punto | null => {
  const z = zonas.value.find((o) => o.zone_id === id);
  if (!z?.points.length) return null;
  return [suma(z.points.map((p) => p[0])) / z.points.length, suma(z.points.map((p) => p[1])) / z.points.length];
};

const flujos = computed(() =>
  (analisis.value ? analisis.value.resumen.flujos : (p3.value?.origen_destino ?? [])).filter(
    (f) => idsLugar.value.has(f.desde) && idsLugar.value.has(f.hacia) && (zonaId.value == null || f.desde === zonaId.value || f.hacia === zonaId.value),
  ),
);

const flechas = computed<FlechaPlano[]>(() =>
  !verFlujos.value
    ? []
    : flujos.value.flatMap((f) => {
        const [desde, hacia] = [centroZona(f.desde), centroZona(f.hacia)];
        return desde && hacia ? [{ desde, hacia, peso: f.personas }] : [];
      }),
);

// --- Comparación entre zonas y rutas -------------------------------------------
const comparacion = computed(() => {
  const filas = analisis.value
    ? analisis.value.resumen.zonas.map((z) => ({ id: z.id, nombre: z.nombre, personas: z.visitantes, permanencia: z.permanencia, densidad: z.densidad as number | null }))
    : p3.value
    ? p3.value.zonas.filter((z) => idsLugar.value.has(z.zone_id)).map((z) => ({ id: z.zone_id, nombre: z.nombre, personas: z.visitantes, permanencia: z.permanencia_media_s, densidad: z.densidad_max }))
    : (datos.value?.zonas ?? []).filter((z) => idsLugar.value.has(z.zone_id)).map((z) => ({ id: z.zone_id, nombre: z.name, personas: z.visitantes, permanencia: z.permanencia_media_s, densidad: null as number | null }));
  const max = Math.max(1, ...filas.map((f) => f.permanencia ?? 0));
  return filas.sort((a, b) => (b.permanencia ?? 0) - (a.permanencia ?? 0)).map((f) => ({ ...f, ancho: (100 * (f.permanencia ?? 0)) / max }));
});

const rutas = computed(() =>
  (analisis.value ? analisis.value.resumen.rutas : (p3.value?.rutas ?? []))
    .filter((ruta) => ruta.zonas.every((id) => idsLugar.value.has(id)) && (zonaId.value == null || ruta.zonas.includes(zonaId.value)))
    .slice(0, 8),
);

// --- Flujo entre zonas: sankey de dos columnas (origen → destino) --------------
const sankey = computed(() => {
  const fs = flujos.value.slice(0, 10);
  const origenes = [...new Map(fs.map((f) => [f.desde, f.desde_nombre])).entries()];
  const destinos = [...new Map(fs.map((f) => [f.hacia, f.hacia_nombre])).entries()];
  const max = Math.max(1, ...fs.map((f) => f.personas));
  const fila = 34;
  const y = (lista: [number, string][], id: number) => 10 + lista.findIndex(([i]) => i === id) * fila + fila / 2;
  return {
    alto: Math.max(origenes.length, destinos.length) * fila + 10,
    origenes: origenes.map(([id, nombre]) => ({ id, nombre, y: y(origenes, id) })),
    destinos: destinos.map(([id, nombre]) => ({ id, nombre, y: y(destinos, id) })),
    enlaces: fs.map((f) => ({ ...f, y1: y(origenes, f.desde), y2: y(destinos, f.hacia), ancho: 1.5 + (7 * f.personas) / max })),
  };
});

// --- Exportación: PDF, CSV y envío por correo ------------------------------------
// Descargar y enviar los reportes necesita el permiso de quien administra (el rol Negocio lo pide en Mi perfil y vale por un tiempo). El
// servidor vuelve a comprobarlo al enviar por correo, que es lo que sale de la plataforma.
const generado = ref("");
const hoy = () => new Date().toISOString().slice(0, 10);
const nombreArchivo = (ext: string) => `insights-${slug.value}-${hoy()}.${ext}`;

const textoRangos = computed(() => rangos.value.map((o, i) => nombreRango(inicioSesion.value, o, i)).join(" · "));
const encabezadoReporte = computed<string[][]>(() => [
  [`Insights · ${config.value?.site.name ?? slug.value}`],
  [`Sesión: ${sesion.value?.name ?? "—"}`, `Zona: ${alcance.value}`],
  ...(conRangos.value ? [[`Rangos: ${textoRangos.value}`]] : []),
  ...(enReproduccion.value ? [[`Hasta: ${hora(inicioSesion.value, instante.value!)}`]] : []),
]);

// --- Línea de tiempo: rangos elegidos de la sesión; sin rangos, el tablero y sus reportes quedan como siempre -----------
const tablasLinea = ref<TablaReporte[]>([]);
const inicioSesion = computed(() => (sesion.value ? new Date(sesion.value.recording_start).getTime() : 0));
const conLinea = computed(() => !modoVivo.value && !vistaSinCapturas.value && !!replay.value && !!sesion.value);
watch(sesionId, () => {
  rangos.value = [];
  instante.value = null;
});

/** Lo que muestra el tablero, en tablas: el CSV y el PDF salen de aquí. */
const tablasReporte = computed<TablaReporte[]>(() => [
  {
    titulo: "Indicadores",
    cabecera: ["Indicador", "Valor", "Detalle"],
    filas: tarjetas.value.map((t) => [t.titulo, t.valor, t.detalle]),
  },
  {
    titulo: "Comparación entre zonas",
    cabecera: ["Zona", "Personas", "Permanencia media (s)", "Densidad máx (pers/m²)"],
    filas: comparacion.value.map((z) => [z.nombre, z.personas, z.permanencia, z.densidad]),
  },
  { titulo: "Flujo entre zonas", cabecera: ["Origen", "Destino", "Personas"], filas: flujos.value.map((f) => [f.desde_nombre, f.hacia_nombre, f.personas]) },
  {
    titulo: "Rutas frecuentes",
    cabecera: ["Ruta frecuente", "Personas", "%"],
    filas: rutas.value.map((ruta) => [ruta.secuencia.join(" → "), ruta.frecuencia, ruta.porcentaje]),
  },
  { titulo: "Entradas por intervalo", cabecera: ["Hora", "Entradas"], filas: barras.value.map((b) => [b.hora, b.v]) },
  {
    titulo: "Conteo por sentido",
    tituloCsv: "Conteo por sentido (línea a media altura de cada cámara)",
    cabecera: ["Cámara", "Sentido", "Total", "Con ID", "Sin ID"],
    filas: filasConteo.value.map((f) => [f.camara, f.sentido.replace(/^[↑↓] /, ""), f.c.total, f.c.conId, f.c.sinId]),
  },
  ...(conLinea.value && conRangos.value ? tablasLinea.value : []),
]);

const sinPermiso = computed(() => !puedeExportar.value);
const sinDatos = computed(() => !datos.value && !modoVivo.value);

/** El PDF del tablero con los mapas, igual que la hoja de impresión. Es el mismo archivo que se descarga y el que se envía por correo. */
async function pdfDelTablero(): Promise<Uint8Array> {
  generado.value = new Date().toLocaleString("es-PE");
  mapasPdf.value = conRangos.value;
  try {
    await nextTick();
    // Los mapas de cada caso recién montados: un momento para que dibujen su plano.
    if (mapasPdf.value) await new Promise((listo) => setTimeout(listo, 600));
    const raiz = document.querySelector("main");
    if (!raiz) throw new Error("No se pudo preparar el reporte.");
    return await aPdfPagina(raiz as HTMLElement);
  } finally {
    mapasPdf.value = false;
  }
}
const generandoPdf = ref(false);
async function exportarPDF() {
  if (!puedeExportar.value || generandoPdf.value) return;
  generandoPdf.value = true;
  mensajeEnvio.value = "";
  try {
    descargar(nombreArchivo("pdf"), (await pdfDelTablero()) as BlobPart, "application/pdf");
  } catch (e) {
    errorEnvio.value = true;
    mensajeEnvio.value = (e as Error).message;
  } finally {
    generandoPdf.value = false;
  }
}
function exportarCSV() {
  if (!puedeExportar.value) return;
  descargar(nombreArchivo("csv"), aCsv(encabezadoReporte.value, tablasReporte.value), "text/csv;charset=utf-8;");
}

const enviando = ref<"" | "pdf" | "csv">("");
const mensajeEnvio = ref("");
const errorEnvio = ref(false);
/** El formato cuyo envío pide el correo de destino ("" = cerrado). */
const envioAbierto = ref<"" | "pdf" | "csv">("");
const CLAVE_DESTINO = "insights.correo-destino";
const correoDestino = ref(leerDestino());
const campoCorreo = ref<HTMLInputElement | null>(null);
function leerDestino() {
  try {
    return localStorage.getItem(CLAVE_DESTINO) ?? "";
  } catch {
    return "";
  }
}
async function abrirEnvio(formato: "pdf" | "csv") {
  envioAbierto.value = envioAbierto.value === formato ? "" : formato;
  mensajeEnvio.value = "";
  if (!envioAbierto.value) return;
  await nextTick();
  campoCorreo.value?.focus();
  campoCorreo.value?.select();
}
async function enviarPorCorreo(formato: "pdf" | "csv") {
  if (!puedeExportar.value || enviando.value) return;
  const para = correoDestino.value.trim();
  if (!para) return;
  enviando.value = formato;
  mensajeEnvio.value = "";
  errorEnvio.value = false;
  try {
    const bytes =
      formato === "csv"
        ? new TextEncoder().encode(aCsv(encabezadoReporte.value, tablasReporte.value))
        : await pdfDelTablero();
    const r = await perfil.enviarReporte(formato, nombreArchivo(formato), aBase64(bytes), para);
    mensajeEnvio.value = `Enviado a ${r.enviado_a}`;
    envioAbierto.value = "";
    try {
      localStorage.setItem(CLAVE_DESTINO, para);
    } catch {
      // sin almacenamiento, la próxima vez se vuelve a escribir
    }
  } catch (e) {
    errorEnvio.value = true;
    mensajeEnvio.value = (e as Error).message;
    void cargarPermisoExportar();
  } finally {
    enviando.value = "";
  }
}
onMounted(cargarPermisoExportar);

// --- Carga ------------------------------------------------------------------------
function irATrafico() {
  document.getElementById("trafico")?.scrollIntoView({ behavior: "smooth", block: "start" });
}

async function cargar() {
  if (modoVivo.value) {
    cargando.value = false;
    return;
  }
  if (!sesionId.value) return;
  cargando.value = true;
  error.value = "";
  try {
    [datos.value, analitica.value, replay.value] = await Promise.all([
      api.insights(slug.value, sesionId.value),
      api.analitica(slug.value, sesionId.value),
      api.replay(slug.value, sesionId.value),
    ]);
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    cargando.value = false;
  }
}
watch(sesionId, cargar);
// Cada captura en vivo que se guarda (sola o a pedido) aparece enseguida en el selector y en Contraste.
watch(capturasVersion, async () => {
  sesiones.value = await api.sesiones(slug.value);
});
watch(modoVivo, (v) => {
  if (v) return;
  cargar();
});

onMounted(async () => {
  try {
    [config.value, sesiones.value] = await Promise.all([api.config(slug.value), api.sesiones(slug.value)]);
    const pedida = typeof route.query.sesion === "string" ? route.query.sesion : "";
    sesionId.value = sesiones.value.find((s) => s.session_id === pedida)?.session_id ?? sesiones.value[0]?.session_id ?? "";
    // Venir desde Registros con una captura elegida: se muestra esa, no lo que pasa ahora.
    if (pedida && sesionId.value === pedida) fijarModoVivo(false);
    if (!sesionId.value) cargando.value = false;
  } catch (e) {
    error.value = (e as Error).message;
    cargando.value = false;
  }
});
</script>

<template>
  <Teleport to="body">
    <div v-if="generandoPdf || enviando === 'pdf'" class="generando-pdf" data-html2canvas-ignore role="status" aria-live="polite" aria-busy="true" data-prueba="generando-pdf">
      <span class="ruedita" aria-hidden="true"></span>
      <b>{{ enviando === "pdf" ? "Enviando PDF…" : "Generando PDF…" }}</b>
    </div>
  </Teleport>
  <section class="page-title">
    <div>
      <h1>Comportamiento de personas</h1>
    </div>
    <div class="replay-filters">
      <label
        >Sesión<select v-model="valorSesion">
          <optgroup label="Tiempo real">
            <option :value="SESION_VIVO">● En vivo · teléfonos</option>
          </optgroup>
          <optgroup label="Guardado en vivo">
            <option v-if="!guardadasVivo.length" :value="SESION_SIN_CAPTURAS">Sin capturas todavía</option>
            <option v-for="s in guardadasVivo" :key="s.session_id" :value="s.session_id">
              {{ s.name || s.session_id.slice(0, 8) }} · {{ s.identities }} personas
            </option>
          </optgroup>
          <optgroup v-if="deVideos.length" label="Videos">
            <option v-for="s in deVideos" :key="s.session_id" :value="s.session_id">
              {{ s.name || s.session_id.slice(0, 8) }} · {{ s.identities }} personas
            </option>
          </optgroup>
          <optgroup v-if="grabadas.length" label="Grabado (dataset)">
            <option v-for="s in grabadas" :key="s.session_id" :value="s.session_id">
              {{ s.name || s.session_id.slice(0, 8) }} · {{ s.identities }} personas
            </option>
          </optgroup>
        </select></label
      >
      <label
        >Zona<select v-model="zonaId" :disabled="!zonas.length">
          <option :value="null">Todas las zonas</option>
          <option v-for="z in zonas" :key="z.zone_id" :value="z.zone_id">{{ z.name }}</option>
        </select></label
      >
      <button type="button" class="ir-trafico" title="Tráfico del sitio por período y franja horaria" @click="irATrafico">Tráfico por franja</button>
      <span v-if="modoVivo" class="pill en-vivo">● EN VIVO</span>
      <span v-if="!modoVivo && analitica" class="pill" :title="`Calculado ${new Date(analitica.computed_at).toLocaleString('es-PE')}`">Parte III</span>
      <span v-if="!modoVivo && analitica?.stale" class="pill aviso-pill" :title="comando">zonas cambiadas · recalcular</span>
      <span v-else-if="!modoVivo && !analisis && sesionId && !cargando && !analitica" class="pill aviso-pill" :title="comando">Parte III sin calcular</span>
      <span v-if="modoVivo && mensajeGuardado" class="muted mensaje-guardado">{{ mensajeGuardado }}</span>
      <span class="export-actions">
        <button type="button" :disabled="sinPermiso || sinDatos || generandoPdf" :title="sinPermiso ? textoPermisoExportar : 'Descarga el tablero completo en PDF, con los mapas'" data-prueba="exportar-pdf" @click="exportarPDF">{{ generandoPdf ? "Generando…" : "Exportar PDF" }}</button>
        <button type="button" :disabled="sinPermiso || sinDatos" :title="sinPermiso ? textoPermisoExportar : 'Tablas para Excel'" data-prueba="exportar-csv" @click="exportarCSV">Exportar CSV</button>
        <button type="button" :class="{ activo: envioAbierto === 'pdf' }" :aria-expanded="envioAbierto === 'pdf'" :disabled="sinPermiso || sinDatos || !!enviando" :title="sinPermiso ? textoPermisoExportar : 'Envía el mismo PDF que se descarga a un correo'" data-prueba="enviar-pdf" @click="abrirEnvio('pdf')">{{ enviando === "pdf" ? "Enviando…" : "✉ Enviar PDF" }}</button>
        <button type="button" :class="{ activo: envioAbierto === 'csv' }" :aria-expanded="envioAbierto === 'csv'" :disabled="sinPermiso || sinDatos || !!enviando" :title="sinPermiso ? textoPermisoExportar : 'Envía las tablas en CSV a un correo'" data-prueba="enviar-csv" @click="abrirEnvio('csv')">{{ enviando === "csv" ? "Enviando…" : "✉ Enviar CSV" }}</button>
      </span>
      <form v-if="envioAbierto && !sinPermiso" class="envio-correo" data-prueba="envio-correo" @submit.prevent="enviarPorCorreo(envioAbierto)" @keydown.esc="envioAbierto = ''">
        <input
          ref="campoCorreo"
          v-model="correoDestino"
          type="email"
          required
          maxlength="254"
          autocomplete="email"
          placeholder="correo de destino"
          aria-label="Correo de destino"
          :disabled="!!enviando"
          data-prueba="correo-destino"
        />
        <button type="submit" class="primary-button" :disabled="!!enviando || !correoDestino.trim()" data-prueba="enviar-correo">
          {{ enviando ? "Enviando…" : `Enviar ${envioAbierto.toUpperCase()}` }}
        </button>
        <button type="button" class="cerrar-envio" aria-label="Cancelar" title="Cancelar" :disabled="!!enviando" @click="envioAbierto = ''">✕</button>
      </form>
      <span v-if="textoPermisoExportar" class="permiso-exportar" :class="{ vigente: puedeExportar }" data-prueba="permiso-exportar">
        {{ textoPermisoExportar }}<RouterLink v-if="sinPermiso" to="/perfil"> · Pedir permiso</RouterLink>
      </span>
      <span v-if="mensajeEnvio" class="mensaje-envio" :class="{ error: errorEnvio }" role="status" data-prueba="mensaje-envio">{{ mensajeEnvio }}</span>
    </div>
  </section>
  <div v-if="modoVivo" class="resumen-sesion" aria-label="Resumen en vivo">
    <span><small>Modo</small><b>● En vivo</b></span>
    <span><small>Desde</small><b>{{ new Date(vivo.inicio.value).toLocaleTimeString("es-PE", { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }) }}</b></span>
    <span><small>Duración</small><b>{{ segundos((vivo.ahora.value - vivo.inicio.value) / 1000) }}</b></span>
    <span><small>Personas</small><b>{{ vivo.resumen.value.personas.toLocaleString() }}</b></span>
    <span><small>Cámaras transmitiendo</small><b>{{ vivo.ranuras.value.filter((r) => r.activa).length }} de {{ vivo.ranuras.value.length }}</b></span>
  </div>
  <div v-else-if="sesion && !vistaSinCapturas" class="resumen-sesion" aria-label="Resumen de la sesión">
    <span><small>Fecha</small><b>{{ new Date(sesion.recording_start).toLocaleDateString("es-PE", { day: "numeric", month: "short", year: "numeric" }) }}</b></span>
    <span><small>Duración</small><b>{{ segundos(sesion.duration_s || (sesion.ended_at ? (Date.parse(sesion.ended_at) - Date.parse(sesion.recording_start)) / 1000 : 0)) }}</b></span>
    <span><small>Personas</small><b>{{ sesion.identities.toLocaleString() }}</b></span>
    <span><small>Puntos de trayectoria</small><b>{{ sesion.points.toLocaleString() }}</b></span>
    <span><small>Cámaras</small><b>{{ config?.cameras.length ?? "—" }}</b></span>
    <span v-if="conRangos" class="rangos-activos" data-prueba="rangos-activos">
      <small>Rangos</small><b>{{ rangos.map((o, i) => `${LETRAS[i]} ${hora(inicioSesion, o.desde)}–${hora(inicioSesion, o.hasta)}`).join(" · ") }}</b>
    </span>
  </div>
  <p v-if="modoVivo && vivo.sinUbicar.value" class="aviso-sin-ubicar" role="status">
    {{ vivo.sinUbicar.value }} de {{ vivo.resumen.value.personas }} sin ubicar en el plano: el teléfono no reconoce el patio.
  </p>
  <section v-if="vistaSinCapturas" class="panel vacio-guardado">
    <div class="panel-heading"><h2>Guardado en vivo</h2></div>
    <p>Todavía no hay capturas guardadas.</p>
  </section>
  <div class="print-header">
    <p class="print-marca">TRACKFLOW · Lima Airport Partners</p>
    <h1>{{ config?.site.name ?? slug }} · Comportamiento de personas</h1>
    <p>Sesión: {{ sesion?.name ?? "—" }} · Zona: {{ alcance }}</p>
    <p v-if="conRangos">Rangos: {{ textoRangos }}</p>
    <p v-if="enReproduccion">Hasta: {{ hora(inicioSesion, instante ?? 0) }}</p>
    <p>Generado {{ generado }}</p>
  </div>
  <p v-if="error" class="error" role="alert">{{ error }}</p>

  <div v-if="!vistaSinCapturas" class="spatial-insights">
    <section class="fila-top">
      <div class="metrics">
        <article v-for="t in tarjetas" :key="t.titulo" class="panel metric" :class="{ vacio: esVacio(t.valor) }">
          <p>{{ t.titulo }}</p>
          <strong>{{ t.valor }}</strong>
          <svg v-if="sparkline(t.serie)" class="sparkline" viewBox="0 0 72 22" preserveAspectRatio="none">
            <polygon :points="`2,20 ${sparkline(t.serie)} 70,20`" class="sparkline-area" />
            <polyline :points="sparkline(t.serie)" />
          </svg>
          <small>{{ t.detalle }}</small>
        </article>
      </div>
    </section>

    <LineaTiempo
      v-if="conLinea && replay"
      v-model:rangos="rangos"
      v-model:instante="instante"
      :class="{ 'sin-rangos': !rangos.length }"
      :replay="replay"
      :zonas="zonas"
      :zona-id="zonaId"
      :inicio="inicioSesion"
      :encabezado="encabezadoReporte"
      :archivo="nombreArchivo('csv').replace(/\.csv$/, '-rangos.csv')"
      @tablas="tablasLinea = $event"
    />

    <section v-for="c in casosPdf" :key="String(c.sel)" class="fila fila-2" data-prueba="mapas-caso">
      <article class="panel">
        <div class="panel-heading">
          <h2>Mapa de movimiento · {{ c.titulo }}</h2>
          <span class="pill">{{ cantidad(c.personas, "recorrido") }}</span>
        </div>
        <PlanoSitio v-if="mapa" class="plano-tablero" :mapa="mapa" :zonas="zonas" :recorridos="c.recorridos" :zona-activa="zonaId" :mostrar-camaras="false" :solo="lugarMapas" zoom v-model:enlace="vistaPlanos" />
      </article>
      <article class="panel">
        <div class="panel-heading">
          <h2>Mapa de calor · {{ c.titulo }}</h2>
        </div>
        <PlanoSitio
          v-if="mapa"
          class="plano-tablero"
          :mapa="mapa"
          :zonas="zonas"
          :calor="c.calor"
          :calor-max="c.tope"
          :celda-calor="CELDA_CALOR"
          :flechas="c.sel == null ? flechas : []"
          :zona-activa="zonaId"
          :mostrar-camaras="false"
          :solo="lugarMapas"
          zoom
          v-model:enlace="vistaPlanos"
        />
      </article>
    </section>

    <section v-if="!casosPdf.length" class="fila fila-2">
      <article class="panel">
        <div class="panel-heading">
          <h2>Mapa de movimiento</h2>
          <span class="heading-meta">
            <span v-if="conRangos" class="segmentado rangos-mapa" role="group" aria-label="Rangos en los mapas">
              <button type="button" :class="{ activa: rangoMapa == null }" @click="rangoMapa = null">Todos</button>
              <button
                v-for="(o, i) in rangos"
                :key="i"
                type="button"
                :class="{ activa: rangoMapa === i }"
                :style="rangoMapa === i ? { background: COLORES[i], borderColor: COLORES[i] } : { color: COLORES[i] }"
                :title="`${hora(inicioSesion, o.desde)}–${hora(inicioSesion, o.hasta)}`"
                @click="rangoMapa = i"
              >
                {{ LETRAS[i] }}
              </button>
            </span>
            <span class="pill">{{ cantidad(nRecorridos, "recorrido") }}</span>
          </span>
        </div>
        <PlanoSitio
          v-if="mapa"
          class="plano-tablero"
          :mapa="mapa"
          :zonas="zonas"
          :recorridos="recorridos"
          :personas="personasAhora"
          :zona-activa="zonaId"
          :mostrar-camaras="false"
          :solo="lugarMapas"
          zoom
          v-model:enlace="vistaPlanos"
          @zona="elegirZona"
        />
        <p v-else class="empty">Sin plano</p>
      </article>

      <article class="panel">
        <div class="panel-heading">
          <h2>Mapa de calor</h2>
          <span class="heading-meta">
            <span v-if="conRangos" class="segmentado rangos-mapa" role="group" aria-label="Rango del mapa de calor">
              <button type="button" :class="{ activa: rangoMapa == null }" @click="rangoMapa = null">Todos</button>
              <button
                v-for="(o, i) in rangos"
                :key="i"
                type="button"
                :class="{ activa: rangoMapa === i }"
                :style="rangoMapa === i ? { background: COLORES[i], borderColor: COLORES[i] } : { color: COLORES[i] }"
                :title="`${hora(inicioSesion, o.desde)}–${hora(inicioSesion, o.hasta)}`"
                @click="rangoMapa = i"
              >
                {{ LETRAS[i] }}
              </button>
            </span>
            <select v-if="p3 && !analisis" v-model="capaCalor" aria-label="Capa del mapa de calor">
              <option value="ocupacion">Ocupación</option>
              <option value="visitantes">Visitantes únicos</option>
            </select>
            <label v-if="p3" class="check"><input v-model="verFlujos" type="checkbox" /> Flujos</label>
          </span>
        </div>
        <PlanoSitio
          v-if="mapa"
          class="plano-tablero"
          :mapa="mapa"
          :zonas="zonas"
          :calor="calorRealzado ?? celdasKDE"
          :calor-max="calorRealzado ? topeCalor(calorRealzado) : undefined"
          :celda-calor="analisis ? analisis.celda : (p3?.kde.celda_m ?? datos?.calor.celda_m)"
          :flechas="flechas"
          :zona-activa="zonaId"
          :mostrar-camaras="false"
          :solo="lugarMapas"
          zoom
          v-model:enlace="vistaPlanos"
          @zona="elegirZona"
        />
        <p v-else class="empty">Sin plano</p>
        <p v-if="mapa && !celdasKDE.length && !cargando" class="empty" role="status" data-prueba="calor-sin-datos">
          Sin datos en este periodo: el mapa de calor está vacío.
        </p>
      </article>
    </section>

    <section class="fila fila-2">
      <article class="panel">
        <div class="panel-heading">
          <h2>Comparación entre zonas</h2>
          <span class="muted">permanencia media</span>
        </div>
        <ul v-if="comparacion.length" class="zone-compare-list">
          <li v-for="z in comparacion" :key="z.id" :class="{ activa: z.id === zonaId }" @click="elegirZona(z.id)">
            <div class="zone-compare-label">
              <b>{{ z.nombre }}</b>
              <span class="muted">{{ z.personas }} pers.<template v-if="z.densidad != null"> · {{ z.densidad.toFixed(2) }} /m²</template></span>
            </div>
            <div class="zone-compare-bar-track">
              <div class="zone-compare-bar" :style="{ width: `${z.ancho}%` }"></div>
              <span class="zone-compare-value">{{ segundos(z.permanencia) }}</span>
            </div>
          </li>
        </ul>
        <p v-else class="empty">Sin datos de zonas</p>
      </article>

      <article class="panel">
        <div class="panel-heading">
          <h2>Rutas frecuentes</h2>
          <span class="pill">{{ rutas.length }}</span>
        </div>
        <ul v-if="rutas.length" class="zone-compare-list">
          <li v-for="(ruta, i) in rutas" :key="i">
            <div class="zone-compare-label">
              <b class="ruta">{{ ruta.secuencia.join(" → ") }}</b>
              <span class="muted">{{ ruta.frecuencia }} pers.</span>
            </div>
            <div class="zone-compare-bar-track">
              <div class="zone-compare-bar" :style="{ width: `${ruta.porcentaje}%` }"></div>
              <span class="zone-compare-value">{{ ruta.porcentaje.toFixed(0) }} %</span>
            </div>
          </li>
        </ul>
        <p v-else class="empty">Sin rutas frecuentes</p>
      </article>
    </section>

    <section class="fila fila-2">

      <article class="panel">
        <div class="panel-heading">
          <h2>Entradas por intervalo</h2>
          <span class="muted">{{ alcance }}<template v-if="p3?.series && !analisis"> · {{ p3.series.paso_s }} s</template><template v-else-if="analisis"> · 10 s</template></span>
        </div>
        <div v-if="barras.length" class="chart">
          <div v-for="(b, i) in barras" :key="i" class="bar-col">
            <b>{{ b.v }}</b><span class="bar" :style="{ height: `${b.alto}px` }" :title="`${b.hora}: ${b.v}`"></span
            ><small :class="{ oculto: !b.rotulo }">{{ b.hora }}</small>
          </div>
        </div>
        <p v-else class="empty">Sin datos</p>
      </article>

      <article class="panel">
        <div class="panel-heading">
          <h2>Flujo entre zonas</h2>
          <span class="pill">{{ flujos.length }}</span>
        </div>
        <svg v-if="flujos.length" class="sankey" :viewBox="`0 0 220 ${sankey.alto}`" :style="{ height: sankey.alto * 1.6 + 'px' }">
          <path
            v-for="e in sankey.enlaces"
            :key="`${e.desde}-${e.hacia}`"
            :d="`M6,${e.y1} C90,${e.y1} 130,${e.y2} 214,${e.y2}`"
            fill="none"
            stroke="var(--blue-600)"
            :stroke-width="e.ancho"
            stroke-opacity=".5"
          />
          <g v-for="o in sankey.origenes" :key="'o' + o.id">
            <circle cx="6" :cy="o.y" r="3" fill="var(--blue-600)" />
            <text x="11" :y="o.y" dy="-5" class="sankey-label">{{ o.nombre }}</text>
          </g>
          <g v-for="d in sankey.destinos" :key="'d' + d.id">
            <circle cx="214" :cy="d.y" r="3" fill="var(--good)" />
            <text x="209" :y="d.y" dy="-5" text-anchor="end" class="sankey-label">{{ d.nombre }}</text>
          </g>
          <text v-for="e in sankey.enlaces" :key="`c${e.desde}-${e.hacia}`" x="110" :y="(e.y1 + e.y2) / 2" dy="-3" text-anchor="middle" class="sankey-count">
            {{ e.personas }}
          </text>
        </svg>
        <p v-else class="empty">Sin transiciones</p>
      </article>
    </section>
  </div>

  <section v-if="!vistaSinCapturas && conteoSentido" class="panel conteo-sentido">
    <div class="panel-heading">
      <h2>Conteo por sentido</h2>
    </div>
    <table>
      <thead>
        <tr><th>Cámara</th><th>Sentido</th><th>Total</th><th>Con ID</th><th>Sin ID</th></tr>
      </thead>
      <tbody>
        <tr v-for="f in filasConteo" :key="f.camara + f.sentido" :class="{ total: f.camara === 'Total' }">
          <td>{{ f.camara }}</td>
          <td>{{ f.sentido }}</td>
          <td><b>{{ f.c.total }}</b></td>
          <td>{{ f.c.conId }}</td>
          <td>{{ f.c.sinId }}</td>
        </tr>
      </tbody>
    </table>
  </section>

  <details v-if="!vistaSinCapturas" class="plegable">
    <summary>Contraste entre sesiones</summary>
    <ContrasteSesiones :sitio="slug" :sesiones="sesiones" :vivo-activo="modoVivo" />
  </details>

  <TraficoSitio :sitio="slug" :config="config" />
</template>

<style scoped>
.generando-pdf {
  position: fixed;
  inset: 0;
  z-index: 1000;
  display: grid;
  place-content: center;
  justify-items: center;
  gap: 12px;
  background: rgba(10, 37, 64, 0.35);
  cursor: wait;
  user-select: none;
}
.generando-pdf b {
  padding: 4px 12px;
  border-radius: var(--radius-s);
  font-size: 13px;
  color: var(--ink);
  background: var(--glass-strong);
}
.ruedita {
  width: 46px;
  height: 46px;
  border: 5px solid rgba(255, 255, 255, 0.45);
  border-top-color: var(--blue-600);
  border-radius: 50%;
  animation: girar 0.8s linear infinite;
}
@keyframes girar {
  to {
    transform: rotate(360deg);
  }
}
.rangos-mapa > button {
  min-height: 22px;
  padding: 2px 8px;
  font-weight: 700;
}
.rangos-mapa > .activa:first-child {
  background: var(--ink);
}
.ir-trafico {
  color: var(--accent-ink);
}
.replay-filters select {
  max-width: 320px;
}
.mensaje-guardado {
  font-size: 12px;
}
.vacio-guardado p {
  margin: 0;
  padding: 12px 14px 14px;
  font-size: 13px;
  line-height: 1.5;
  color: var(--ink-soft);
}
.plegable {
  margin-top: 14px;
}
.plegable summary {
  cursor: pointer;
  padding: 9px 14px;
  border: 1px solid var(--glass-line);
  border-radius: var(--radius);
  background: var(--glass);
  box-shadow: var(--shadow-m);
  font-size: 13px;
  font-weight: 650;
  list-style: none;
}
.plegable[open] summary {
  margin-bottom: 10px;
}
.capturada {
  color: #b3243d;
  background: rgba(217, 45, 74, 0.12);
  border-color: rgba(217, 45, 74, 0.35);
}
.en-vivo {
  color: #fff;
  background: #d92d4a;
  border-color: transparent;
}
.aviso-pill {
  background: rgba(245, 158, 11, 0.2);
  cursor: help;
}
.permiso-exportar {
  font-size: 12px;
  color: var(--ink-soft);
}
.permiso-exportar.vigente {
  color: var(--good, #0e9b74);
  font-weight: 650;
}
.envio-correo {
  display: flex;
  align-items: center;
  gap: 6px;
}
.envio-correo input {
  width: 230px;
  min-height: 30px;
  padding: 4px 9px;
  font-size: 13px;
}
.envio-correo .cerrar-envio {
  min-width: 30px;
  padding: 4px 8px;
}
.export-actions button.activo {
  border-color: var(--blue-600);
  color: var(--blue-600);
}
.mensaje-envio {
  font-size: 12.5px;
  color: var(--good, #0e9b74);
}
.mensaje-envio.error {
  color: #dc2626;
}
.heading-meta {
  display: flex;
  align-items: center;
  gap: 8px;
}
.heading-meta select {
  width: auto;
  min-height: 26px;
  padding: 3px 6px;
  font-size: 10.5px;
}
.check {
  display: flex;
  align-items: center;
  gap: 4px;
  font-size: 10.5px;
}
.plano-tablero {
  margin: 10px;
  width: calc(100% - 20px);
}
.plano-tablero :deep(.lienzo-plano) {
  max-height: 460px;
}
.chart {
  gap: 3px;
}
.chart .bar-col {
  flex: 1;
  min-width: 18px;
  overflow: visible;
}
.chart small.oculto {
  visibility: hidden;
}
.zone-compare-list li {
  cursor: pointer;
  border-radius: 8px;
}
.zone-compare-list li.activa .zone-compare-label b {
  color: var(--blue-600);
}
.zone-compare-list li.activa .zone-compare-bar {
  background: var(--blue-500);
}
.ruta {
  font-weight: 600;
}
/* El valor va sobre la barra: un halo del color del panel lo deja legible aunque la barra lo cubra. */
.zone-compare-value {
  color: var(--ink);
  paint-order: stroke;
  text-shadow:
    0 0 3px var(--glass-strong),
    0 0 6px var(--glass-strong);
}
.empty {
  margin: 12px;
}
.aviso-sin-ubicar {
  margin: 10px 0 0;
  padding: 10px 14px;
  border-radius: var(--radius-s);
  border: 1px solid color-mix(in srgb, var(--warn, #d97706) 45%, transparent);
  background: color-mix(in srgb, var(--warn, #d97706) 10%, transparent);
  font-size: 13px;
}
.conteo-sentido {
  margin-top: 14px;
}
.conteo-sentido table {
  width: calc(100% - 24px);
  margin: 0 12px;
  border-collapse: collapse;
  font-size: 13px;
  font-variant-numeric: tabular-nums;
}
.conteo-sentido th,
.conteo-sentido td {
  padding: 6px 8px;
  border-bottom: 1px solid var(--glass-line);
  text-align: right;
}
.conteo-sentido th:nth-child(-n + 2),
.conteo-sentido td:nth-child(-n + 2) {
  text-align: left;
}
.conteo-sentido th {
  font-size: 11px;
  font-weight: 600;
  color: var(--ink-soft);
}
.conteo-sentido tr.total td {
  font-weight: 600;
}
.conteo-sentido td.oculto {
  color: var(--ink-soft);
  font-style: italic;
}
</style>
