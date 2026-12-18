// Package all links every risk simulator adapter into a binary (cmd/ only).
package all

import (
	_ "harbour/backend/adapters/risk/alchemy"
	_ "harbour/backend/adapters/risk/simulatev1"
)
