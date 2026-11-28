package telefonos

import (
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"
)

func TestRegistro(t *testing.T) {
	r := NuevoRegistro()
	uno, err := r.Agregar("  Entrada  ", "http://127.0.0.1:8092/video?token=a")
	if err != nil || uno.Nombre != "Entrada" || len(uno.ID) != 12 {
		t.Fatalf("Agregar = %+v, %v", uno, err)
	}
	dos, err := r.Agregar("", "http://127.0.0.1:8092/video?token=b")
	if err != nil || dos.Nombre != "Teléfono 2" {
		t.Fatalf("nombre por defecto = %+v, %v", dos, err)
	}
	if _, err = r.Agregar("x", "http://127.0.0.1:8092/video?token=a"); !errors.Is(err, ErrInvalido) {
		t.Fatalf("URL repetida: %v", err)
	}
	for _, mala := range []string{"ftp://x/video", "no es url", "http:///sin-host"} {
		if _, err = r.Agregar("", mala); !errors.Is(err, ErrInvalido) {
			t.Errorf("%q debería rechazarse: %v", mala, err)
		}
	}
	for i := 0; len(r.Lista()) < Maximo; i++ {
		if _, err = r.Agregar("", fmt.Sprintf("http://h/video?token=%d", i)); err != nil {
			t.Fatal(err)
		}
	}
	if _, err = r.Agregar("", "http://h/video?token=sobra"); !errors.Is(err, ErrInvalido) {
		t.Fatalf("pasado el máximo debe rechazarse: %v", err)
	}
	if err = r.Quitar(uno.ID); err != nil || len(r.Lista()) != Maximo-1 {
		t.Fatalf("Quitar = %v (%d)", err, len(r.Lista()))
	}
	if err = r.Quitar(uno.ID); !errors.Is(err, ErrNoEncontrado) {
		t.Fatalf("quitar dos veces: %v", err)
	}
}

func TestCamaraPorOrdenDeIngreso(t *testing.T) {
	r := NuevoRegistro()
	uno, _ := r.Agregar("izquierda", "http://h/video?token=1")
	dos, _ := r.Agregar("derecha", "http://h/video?token=2")
	if uno.Camara != 1 || dos.Camara != 2 {
		t.Fatalf("cámaras = %d, %d; quiero 1 y 2", uno.Camara, dos.Camara)
	}
	// Si la cámara 1 sale y vuelve a entrar, recupera el 1 (el menor libre); la 2 sigue siendo la 2.
	if err := r.Quitar(uno.ID); err != nil {
		t.Fatal(err)
	}
	otra, _ := r.Agregar("izquierda", "http://h/video?token=3")
	tres, _ := r.Agregar("", "http://h/video?token=4")
	if otra.Camara != 1 || tres.Camara != 3 {
		t.Fatalf("al volver: %d y %d; quiero 1 y 3", otra.Camara, tres.Camara)
	}
}

// Una fuente de prueba queda marcada: es lo que la web usa para no guardar sus capturas en la base.
func TestFuenteSimulada(t *testing.T) {
	r := NuevoRegistro()
	real, err := r.Agregar("Hall", "http://h/video?token=real")
	if err != nil || real.Simulado {
		t.Fatalf("un teléfono normal no es de prueba: %+v %v", real, err)
	}
	prueba, err := r.AgregarSimulado("Prueba", "http://h/video?token=prueba")
	if err != nil || !prueba.Simulado {
		t.Fatalf("la fuente de prueba debe quedar marcada: %+v %v", prueba, err)
	}
	lista := r.Lista()
	if len(lista) != 2 || lista[0].Simulado || !lista[1].Simulado {
		t.Fatalf("la lista conserva la marca: %+v", lista)
	}
	// Las mismas reglas que Agregar: URL válida y sin repetir.
	if _, err = r.AgregarSimulado("otra", "http://h/video?token=prueba"); !errors.Is(err, ErrInvalido) {
		t.Errorf("URL repetida = %v", err)
	}
	if _, err = r.AgregarSimulado("otra", "no-es-una-url"); !errors.Is(err, ErrInvalido) {
		t.Errorf("URL inválida = %v", err)
	}
}

// Con el en vivo prendido el teléfono dice qué cámara es: queda con ese número, y si otro ya la tiene no entra.
func TestCamaraElegida(t *testing.T) {
	r := NuevoRegistro()
	seis, err := r.AgregarCon(Nuevo{Nombre: "izquierda", URL: "http://h/video?token=6", Camara: 6, Elegida: true})
	if err != nil || seis.Camara != 6 || !seis.Elegida {
		t.Fatalf("cam06 elegida = %+v, %v", seis, err)
	}
	if _, err = r.AgregarCon(Nuevo{Nombre: "otro", URL: "http://h/video?token=x", Camara: 6, Elegida: true}); !errors.Is(err, ErrOcupada) {
		t.Fatalf("cam06 tomada debe rechazarse: %v", err)
	}
	// Sin elegir, el menor libre (la 6 ya está tomada, pero el 1 no).
	sin, _ := r.Agregar("sin elegir", "http://h/video?token=1")
	if sin.Camara != 1 || sin.Elegida {
		t.Fatalf("sin elegir = %+v", sin)
	}
	// Pedida sin elegir (la réplica conserva el número de la laptop): esa si está libre; si no, la menor libre.
	siete, _ := r.AgregarCon(Nuevo{URL: "http://h/video?token=7", Camara: 7})
	otra, _ := r.AgregarCon(Nuevo{URL: "http://h/video?token=7b", Camara: 7})
	if siete.Camara != 7 || siete.Elegida || otra.Camara != 2 {
		t.Fatalf("pedidas = %d y %d; quiero 7 y 2", siete.Camara, otra.Camara)
	}
	for _, mala := range []Nuevo{{URL: "http://h/video?token=m1", Camara: 100}, {URL: "http://h/video?token=m2", Camara: -1},
		{URL: "http://h/video?token=m3", Elegida: true}} {
		if _, err = r.AgregarCon(mala); !errors.Is(err, ErrInvalido) {
			t.Errorf("%+v debería rechazarse: %v", mala, err)
		}
	}
}

func TestEnVivo(t *testing.T) {
	r := NuevoRegistro()
	if e := r.EnVivo(); e.Activo {
		t.Fatalf("al empezar está apagado: %+v", e)
	}
	if err := r.FijarEnVivo(EnVivo{Activo: true, Zona: " Pasillo del Edificio D ", Camaras: []string{"cam06", "cam07"}}); err != nil {
		t.Fatal(err)
	}
	if e := r.EnVivo(); !e.Activo || e.Zona != "Pasillo del Edificio D" || len(e.Camaras) != 2 || e.Camaras[1] != "cam07" {
		t.Fatalf("prendido = %+v", e)
	}
	// Si la web deja de renovarlo, se apaga solo.
	r.vence = time.Now().Add(-time.Second)
	if e := r.EnVivo(); e.Activo {
		t.Fatalf("vencido sigue prendido: %+v", e)
	}
	_ = r.FijarEnVivo(EnVivo{Activo: true, Zona: "Patio", Camaras: []string{"cam01"}})
	if err := r.FijarEnVivo(EnVivo{Zona: "Patio", Camaras: []string{"cam01"}}); err != nil || r.EnVivo().Activo {
		t.Fatalf("apagarlo: %v %+v", err, r.EnVivo())
	}
	for _, malo := range []EnVivo{{Activo: true, Camaras: []string{"cam1"}}, {Activo: true, Camaras: []string{"cam06", "cam06"}},
		{Activo: true, Camaras: []string{"cam00"}}, {Activo: true, Zona: strings.Repeat("z", 61)}} {
		if err := r.FijarEnVivo(malo); !errors.Is(err, ErrInvalido) {
			t.Errorf("%+v debería rechazarse: %v", malo, err)
		}
	}
}
