SHELL := /bin/bash
.DEFAULT_GOAL := help

PREFIX ?= $(HOME)/.local
BINDIR ?= $(PREFIX)/bin
COMMAND ?= sbx-pi
REGISTRY ?= docker.io
DOCKERHUB_USERNAME ?= vposvistelik
IMAGE_NAME ?= sbx-kit-pi
KIT_VERSION := $(shell node -p "require('./package.json').version")
IMAGE ?= $(REGISTRY)/$(DOCKERHUB_USERNAME)/$(IMAGE_NAME):$(KIT_VERSION)
PI_AGENT_VERSION := $(shell grep -E '^ARG PI_AGENT_VERSION=' Dockerfile | head -1 | cut -d= -f2)

.PHONY: help image publish install uninstall

help: ## Show available targets
	@awk 'BEGIN { FS = ":.*## "; printf "Usage: make <target>\n\n" } /^[a-zA-Z_-]+:.*## / { printf "  %-10s %s\n", $$1, $$2 }' $(MAKEFILE_LIST)

image: ## Build and smoke-test the sandbox image
	docker build --pull --build-arg PI_AGENT_VERSION=$(PI_AGENT_VERSION) -t "$(IMAGE)" .
	docker run --rm --network none --entrypoint bash "$(IMAGE)" -c 'test "$$PI_SKIP_VERSION_CHECK" = 1 && test "$$(readlink -f "$$(command -v pi)")" = /opt/sbx-kit-pi/runtime/node_modules/@earendil-works/pi-coding-agent/dist/cli.js && test ! -e /opt/sbx-kit-pi/runtime/node_modules/@earendil-works/pi-coding-agent/dist/bundle && node /opt/sbx-kit-pi/scripts/check-pi-runtime.mts /opt/sbx-kit-pi/runtime && test "$$(pi --version)" = "$(PI_AGENT_VERSION)" && test -r /opt/sbx-kit-pi/extensions/agents-postprocessor.ts && test -r /opt/sbx-kit-pi/extensions/host-rpc.ts && test -r /opt/sbx-kit-pi/scripts/host-rpc-protocol.mts && test -r /opt/sbx-kit-pi/extensions/token-usage.ts && test -x /opt/sbx-kit-pi/scripts/container-entrypoint && test -r /opt/sbx-kit-pi/extensions/codex-auth.ts && test -r /opt/sbx-kit-pi/scripts/codex-guest-start.mts && node --input-type=module -e "await import(\"/opt/sbx-kit-pi/scripts/host-rpc-protocol.mts\")" && pi --offline --no-extensions --extension /opt/sbx-kit-pi/extensions/agents-postprocessor.ts --extension /opt/sbx-kit-pi/extensions/host-rpc.ts --extension /opt/sbx-kit-pi/extensions/token-usage.ts --list-models openai-codex >/dev/null'
	docker run --rm --network none -e SBX_PI_CODEX_METADATA="$$(node -e 'console.log(JSON.stringify({schemaVersion:1,accountId:"image-smoke-account",expiresAt:Date.now()+60000}))')" "$(IMAGE)" --offline --list-models openai-codex >/dev/null
	docker run --rm --network none -e SBX_PI_CLI_TEST_RUNTIME=/opt/sbx-kit-pi/runtime -e SBX_PI_CLI_TEST_KIT=/opt/sbx-kit-pi --mount "type=bind,src=$(CURDIR),dst=/validation,readonly" --entrypoint node "$(IMAGE)" --test /validation/tests/codex-placeholder-cli.test.mts

publish: image ## Build, verify, and push the versioned image
	docker push "$(IMAGE)"

install: ## Install a global user command at $(BINDIR)/$(COMMAND)
	@node -e 'const [major, minor] = process.versions.node.split(".").map(Number); if (major < 22 || (major === 22 && minor < 19) || !process.features.typescript) process.exit(1); import("smol-toml").catch(() => process.exit(1))' >/dev/null 2>&1 || { printf 'Install an official Node.js 22.19+ build with TypeScript support and run npm ci --omit=dev --ignore-scripts before make install\n' >&2; exit 1; }
	@mkdir -p "$(BINDIR)"
	@ln -sfn "$(CURDIR)/scripts/run" "$(BINDIR)/$(COMMAND)"
	@printf 'Installed %s -> %s\n' "$(BINDIR)/$(COMMAND)" "$(CURDIR)/scripts/run"
	@case ":$$PATH:" in *":$(BINDIR):"*) ;; *) printf 'Add %s to PATH, for example in ~/.profile:\n  export PATH="%s:$$PATH"\n' "$(BINDIR)" "$(BINDIR)" ;; esac

uninstall: ## Remove the user command installed by this checkout
	@if [[ -L "$(BINDIR)/$(COMMAND)" && "$$(readlink -f "$(BINDIR)/$(COMMAND)")" == "$(CURDIR)/scripts/run" ]]; then \
		rm "$(BINDIR)/$(COMMAND)"; \
		printf 'Removed %s\n' "$(BINDIR)/$(COMMAND)"; \
	else \
		printf 'Refusing to remove %s: it is not a symlink to this checkout\n' "$(BINDIR)/$(COMMAND)" >&2; \
		exit 1; \
	fi
