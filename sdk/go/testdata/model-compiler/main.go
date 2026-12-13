// The qualification lab uses this program to seed a disposable OpenFGA store
// before the public SDK workers connect and verify the model independently.
package main

import (
	"encoding/json"
	"fmt"
	"io"
	"os"

	"github.com/techsavvyash/heimdall/sdk/go/internal/configuration"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

func run(input io.Reader, output io.Writer) error {
	raw, err := io.ReadAll(io.LimitReader(input, (1<<20)+1))
	if err != nil {
		return err
	}
	manifest, err := configuration.ParseManifest(raw)
	if err != nil {
		return err
	}
	model, err := contract.CompileTenantModel(manifest, contract.Binding{
		ProductID: manifest.ProductID, ClientKey: "web",
		ManifestVersion: manifest.Version, TransportProfile: "loopback",
	})
	if err != nil {
		return err
	}
	return json.NewEncoder(output).Encode(model)
}

func main() {
	if err := run(os.Stdin, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, "Could not compile qualification model")
		os.Exit(1)
	}
}
