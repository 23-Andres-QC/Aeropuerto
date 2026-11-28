package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// Aeropuerto es la lista de Teléfonos de backend-vivo (el backend de las cámaras en vivo): la que lee el modelo
// (Modelo/Test Modelo/camara_telefono.py) para saber qué cámaras procesar.
type Aeropuerto interface {
	// Registrar agrega una cámara y devuelve su id en la plataforma (tel-…). Con camara > 0 es la que eligió el teléfono
	// (6 = cam06); si otro ya la tiene, el error es un errOcupada.
	Registrar(ctx context.Context, nombre, url string, camara int) (string, error)
	// Quitar la saca de la lista; que ya no esté no es un error.
	Quitar(ctx context.Context, id string) error
	// Telefonos es la lista actual, con las cámaras agregadas por otra vía.
	Telefonos(ctx context.Context) ([]Telefono, error)
	// EnVivo es el en vivo que prendió la web: la zona y sus cámaras.
	EnVivo(ctx context.Context) (EnVivo, error)
}

// Telefono es una cámara de la lista de Teléfonos.
type Telefono struct {
	ID      string `json:"id"`
	Nombre  string `json:"nombre"`
	Camara  int    `json:"camara,omitempty"`  // 1, 2, … por orden de ingreso (lo asigna backend-vivo), o la que eligió
	Elegida bool   `json:"elegida,omitempty"` // el teléfono eligió su cámara (Camara 6 = cam06)
}

// EnVivo es el en vivo de la web (GET /api/v1/envivo de backend-vivo).
type EnVivo struct {
	Activo  bool     `json:"activo"`
	Zona    string   `json:"zona,omitempty"`
	Camaras []string `json:"camaras,omitempty"`
}

// errOcupada: la cámara que eligió el teléfono ya la tiene otro.
type errOcupada string

func (e errOcupada) Error() string { return string(e) }

// APIAeropuerto habla con /api/v1/telefonos del backend.
type APIAeropuerto struct {
	base    string
	cliente *http.Client
}

func NuevaAPIAeropuerto(base string) *APIAeropuerto {
	return &APIAeropuerto{base: strings.TrimRight(base, "/"), cliente: &http.Client{Timeout: 5 * time.Second}}
}

func (a *APIAeropuerto) Registrar(ctx context.Context, nombre, url string, camara int) (string, error) {
	datos := map[string]any{"nombre": nombre, "url": url}
	if camara > 0 {
		datos["camara"], datos["elegida"] = camara, true
	}
	cuerpo, _ := json.Marshal(datos)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, a.base+"/api/v1/telefonos", bytes.NewReader(cuerpo))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := a.cliente.Do(req)
	if err != nil {
		return "", errors.New("el backend de las cámaras en vivo no responde")
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusConflict && camara > 0 {
		return "", errOcupada(fmt.Sprintf("cam%02d ya la tiene otro teléfono: elige otra.", camara))
	}
	if resp.StatusCode != http.StatusCreated {
		return "", errorDe(resp)
	}
	var telefono struct {
		ID string `json:"id"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&telefono); err != nil || telefono.ID == "" {
		return "", errors.New("respuesta inesperada de la plataforma")
	}
	return telefono.ID, nil
}

func (a *APIAeropuerto) Quitar(ctx context.Context, id string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodDelete, a.base+"/api/v1/telefonos/"+id, nil)
	if err != nil {
		return err
	}
	resp, err := a.cliente.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 && resp.StatusCode != http.StatusNotFound {
		return errorDe(resp)
	}
	return nil
}

func (a *APIAeropuerto) Telefonos(ctx context.Context) ([]Telefono, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, a.base+"/api/v1/telefonos", nil)
	if err != nil {
		return nil, err
	}
	resp, err := a.cliente.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, errorDe(resp)
	}
	var lista []Telefono
	if err := json.NewDecoder(resp.Body).Decode(&lista); err != nil {
		return nil, err
	}
	return lista, nil
}

func (a *APIAeropuerto) EnVivo(ctx context.Context) (EnVivo, error) {
	var e EnVivo
	datos, err := a.leerJSON(ctx, "/api/v1/envivo")
	if err != nil {
		return e, err
	}
	return e, json.Unmarshal(datos, &e)
}

// Personas junta la memoria de identidades para el panel «Personas» de la página:
// el resumen, las fichas (sin vectores) y la lista de Teléfonos para nombrar las cámaras.
func (a *APIAeropuerto) Personas(ctx context.Context) ([]byte, error) {
	partes := map[string]json.RawMessage{}
	for clave, ruta := range map[string]string{"resumen": "/api/v1/personas/resumen",
		"fichas": "/api/v1/personas/fichas", "telefonos": "/api/v1/telefonos"} {
		datos, err := a.leerJSON(ctx, ruta)
		if err != nil {
			return nil, err
		}
		partes[clave] = datos
	}
	return json.Marshal(partes)
}

func (a *APIAeropuerto) leerJSON(ctx context.Context, ruta string) (json.RawMessage, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, a.base+ruta, nil)
	if err != nil {
		return nil, err
	}
	resp, err := a.cliente.Do(req)
	if err != nil {
		return nil, errors.New("el backend de las cámaras en vivo no responde")
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, errorDe(resp)
	}
	datos, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return nil, err
	}
	if !json.Valid(datos) {
		return nil, errors.New("respuesta inesperada de la plataforma")
	}
	return datos, nil
}

// errorDe devuelve el mensaje {"error": "…"} del backend (ej. «máximo 8 teléfonos a la vez»).
func errorDe(resp *http.Response) error {
	var cuerpo struct {
		Error string `json:"error"`
	}
	if json.NewDecoder(resp.Body).Decode(&cuerpo) == nil && cuerpo.Error != "" {
		return errors.New(cuerpo.Error)
	}
	return fmt.Errorf("la plataforma respondió %d", resp.StatusCode)
}
