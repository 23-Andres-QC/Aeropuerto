// Package telefonos lleva la lista de cámaras en vivo que procesa el modelo
// (Modelo/Test Modelo/camara_telefono.py). Vive solo en memoria: un reinicio la
// vacía y las cámaras web se vuelven a registrar solas.
package telefonos

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"
)

// Maximo de cámaras que el modelo procesa a la vez.
const Maximo = 8

var (
	ErrInvalido     = errors.New("dato inválido")
	ErrNoEncontrado = errors.New("teléfono no encontrado")
	// ErrOcupada: la cámara que eligió el teléfono ya la tiene otro.
	ErrOcupada = errors.New("cámara ocupada")
)

// MaxCamara es el número más alto de cámara (cam01 … cam99).
const MaxCamara = 99

type Telefono struct {
	ID     string `json:"id"`
	Nombre string `json:"nombre"`
	URL    string `json:"url"`
	// Camara es su número (1, 2, …) por orden de ingreso: el menor libre al unirse. La web lo pone en el plano como
	// cam01, cam02… y el modelo prueba primero las referencias de esa cámara para ubicarlo.
	Camara int `json:"camara"`
	// Elegida: el teléfono dijo qué cámara es (6 = cam06) al unirse con el en vivo prendido; no es su orden de ingreso.
	Elegida bool `json:"elegida,omitempty"`
	// Simulado marca una fuente de prueba (un teléfono simulado por un script, un video que hace de cámara): la web
	// muestra lo que ve, pero sus capturas nunca se guardan en la base.
	Simulado bool `json:"simulado"`
}

// Nuevo es lo que se registra: con Camara > 0 se pide esa cámara (la menor libre si está tomada, o ErrOcupada si es Elegida).
type Nuevo struct {
	Nombre, URL string
	Simulado    bool
	Camara      int
	Elegida     bool
}

type Registro struct {
	mu        sync.Mutex
	telefonos []Telefono
	enVivo    EnVivo
	vence     time.Time
}

func NuevoRegistro() *Registro { return &Registro{} }

func (r *Registro) Lista() []Telefono {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]Telefono{}, r.telefonos...)
}

// Agregar registra una cámara por la URL de su MJPEG; el nombre por defecto es «Teléfono N».
func (r *Registro) Agregar(nombre, direccion string) (Telefono, error) {
	return r.AgregarCon(Nuevo{Nombre: nombre, URL: direccion})
}

// AgregarSimulado registra una fuente de prueba: igual que Agregar, pero marcada para que la web no guarde lo que capture.
func (r *Registro) AgregarSimulado(nombre, direccion string) (Telefono, error) {
	return r.AgregarCon(Nuevo{Nombre: nombre, URL: direccion, Simulado: true})
}

// AgregarCon registra una cámara con todo lo que trae (ver Nuevo).
func (r *Registro) AgregarCon(n Nuevo) (Telefono, error) {
	nombre, direccion, simulado := strings.TrimSpace(n.Nombre), strings.TrimSpace(n.URL), n.Simulado
	if n.Camara < 0 || n.Camara > MaxCamara || (n.Elegida && n.Camara == 0) {
		return Telefono{}, fmt.Errorf("%w: la cámara va de 1 a %d", ErrInvalido, MaxCamara)
	}
	u, err := url.Parse(direccion)
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") || len(direccion) > 500 {
		return Telefono{}, fmt.Errorf("%w: la URL debe ser el MJPEG http(s)://…/video?token=… de la cámara", ErrInvalido)
	}
	if len([]rune(nombre)) > 40 {
		return Telefono{}, fmt.Errorf("%w: el nombre admite hasta 40 caracteres", ErrInvalido)
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.telefonos) >= Maximo {
		return Telefono{}, fmt.Errorf("%w: máximo %d teléfonos a la vez", ErrInvalido, Maximo)
	}
	for _, t := range r.telefonos {
		if t.URL == direccion {
			return Telefono{}, fmt.Errorf("%w: esa URL ya está agregada como «%s»", ErrInvalido, t.Nombre)
		}
	}
	if nombre == "" {
		nombre = fmt.Sprintf("Teléfono %d", len(r.telefonos)+1)
	}
	b := make([]byte, 4)
	_, _ = rand.Read(b)
	usadas := map[int]string{}
	for _, otro := range r.telefonos {
		usadas[otro.Camara] = otro.Nombre
	}
	camara := n.Camara
	if quien, tomada := usadas[camara]; tomada && n.Elegida {
		return Telefono{}, fmt.Errorf("%w: cam%02d ya la tiene «%s»", ErrOcupada, camara, quien)
	}
	libre := func(c int) bool { _, tomada := usadas[c]; return !tomada }
	if camara == 0 || !libre(camara) {
		camara = 1
		for !libre(camara) {
			camara++
		}
	}
	t := Telefono{ID: "tel-" + hex.EncodeToString(b), Nombre: nombre, URL: direccion, Camara: camara, Elegida: n.Elegida, Simulado: simulado}
	r.telefonos = append(r.telefonos, t)
	return t, nil
}

func (r *Registro) Quitar(id string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	for i, t := range r.telefonos {
		if t.ID == id {
			r.telefonos = append(r.telefonos[:i], r.telefonos[i+1:]...)
			return nil
		}
	}
	return ErrNoEncontrado
}

// EnVivo es el modo en vivo que prendió la web: la zona que se graba y sus cámaras, para que cada teléfono diga cuál es
// antes de unirse. La web lo renueva mientras está prendido; si deja de hacerlo (se cerró), a los VigenciaEnVivo se apaga.
type EnVivo struct {
	Activo  bool     `json:"activo"`
	Zona    string   `json:"zona,omitempty"`
	Camaras []string `json:"camaras,omitempty"`
}

// VigenciaEnVivo: lo que dura el en vivo sin que la web lo renueve (lo hace cada 3 s).
const VigenciaEnVivo = 20 * time.Second

var camaraValida = regexp.MustCompile(`^cam[0-9]{2}$`)

// FijarEnVivo guarda el en vivo de la web (o lo apaga, con Activo en false).
func (r *Registro) FijarEnVivo(e EnVivo) error {
	e.Zona = strings.TrimSpace(e.Zona)
	if len([]rune(e.Zona)) > 60 || len(e.Camaras) > Maximo {
		return fmt.Errorf("%w: zona de hasta 60 caracteres y hasta %d cámaras", ErrInvalido, Maximo)
	}
	vistas := map[string]bool{}
	for _, c := range e.Camaras {
		if !camaraValida.MatchString(c) || c == "cam00" || vistas[c] {
			return fmt.Errorf("%w: las cámaras van como cam01 … cam99, sin repetir", ErrInvalido)
		}
		vistas[c] = true
	}
	if !e.Activo {
		e = EnVivo{}
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.enVivo, r.vence = e, time.Now().Add(VigenciaEnVivo)
	return nil
}

// EnVivo es el en vivo vigente (apagado si la web no lo renovó a tiempo).
func (r *Registro) EnVivo() EnVivo {
	r.mu.Lock()
	defer r.mu.Unlock()
	if !r.enVivo.Activo || time.Now().After(r.vence) {
		return EnVivo{}
	}
	return EnVivo{Activo: true, Zona: r.enVivo.Zona, Camaras: append([]string{}, r.enVivo.Camaras...)}
}
