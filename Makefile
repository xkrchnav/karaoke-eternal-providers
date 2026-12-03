.PHONY: install dev build start typecheck test test-e2e docker-up docker-down docker-logs clean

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

docker-down:
	docker compose down

docker-logs:
	docker compose logs -f provider

clean:
	rm -rf dist node_modules .verify
