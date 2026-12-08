# SPDX-License-Identifier: GPL-2.0-or-later

UUID := $(shell python3 -c 'import json;print(json.load(open("metadata.json"))["uuid"])')
VERSION := $(shell python3 -c 'import json;print(json.load(open("metadata.json")).get("version-name","dev"))')
SOURCES := metadata.json extension.js prefs.js translator.js languages.js stylesheet.css LICENSE
SCHEMA := schemas/org.gnome.shell.extensions.translate-selected-text.gschema.xml
ZIP := build/$(UUID).shell-extension.zip

.PHONY: all check pack install uninstall clean

all: pack

## check: validate the schema, metadata and JavaScript syntax
check:
	glib-compile-schemas --strict --dry-run schemas
	python3 -c 'import json;json.load(open("metadata.json"))'
	@mkdir -p build/check
	@for f in *.js; do cp $$f build/check/$${f%.js}.mjs; node --check build/check/$${f%.js}.mjs || exit 1; done
	@echo "All checks passed."

## pack: build the zip to upload to extensions.gnome.org (or install with gnome-extensions)
pack: $(ZIP)

$(ZIP): $(SOURCES) $(SCHEMA)
	rm -rf build/stage
	mkdir -p build/stage/schemas
	cp $(SOURCES) build/stage/
	cp $(SCHEMA) build/stage/schemas/
	rm -f $(ZIP)
	cd build/stage && zip -qr ../$(notdir $(ZIP)) .
	@echo "Built $(ZIP) (version $(VERSION))"

## install: install for the current user (log out and back in afterwards)
install:
	./install.sh

## uninstall: remove the extension for the current user
uninstall:
	gnome-extensions uninstall $(UUID)

clean:
	rm -rf build
	rm -f schemas/gschemas.compiled
