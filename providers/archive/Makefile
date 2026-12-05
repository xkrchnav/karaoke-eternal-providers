.PHONY: install dev build start typecheck test test-e2e docker-up docker-pull docker-down docker-logs release clean

install:
	npm install

dev:
	npm run dev

build:
	npm run build

start:
	npm start

typecheck:
	npm run typecheck

test:
	npm test

test-e2e:
	npm run test:e2e

docker-up:
	docker compose up -d --build

# Use the published image instead of a local build (set PROVIDER_IMAGE in .env).
docker-pull:
	docker compose pull provider
	docker compose up -d

docker-down:
	docker compose down

docker-logs:
	docker compose logs -f provider

# Tagging is what publishes the multi-arch image to GHCR (see .github/workflows/release.yml).
release:
	@test -n "$(VERSION)" || (echo "usage: make release VERSION=v0.1.0" && exit 1)
	git tag -a "$(VERSION)" -m "$(VERSION)"
	git push origin "$(VERSION)"

clean:
	rm -rf dist node_modules
