PROVIDERS := youtube archive
SERVICES := media-tracker-service

.PHONY: install typecheck test build e2e docker-build stack-up stack-build stack-down stack-logs release clean

install:
	@for p in $(PROVIDERS); do echo "==> $$p"; (cd providers/$$p && npm ci) || exit 1; done
	@for s in $(SERVICES); do echo "==> $$s"; (cd services/$$s && npm ci) || exit 1; done

typecheck:
	@for p in $(PROVIDERS); do echo "==> $$p"; (cd providers/$$p && npm run typecheck) || exit 1; done
	@for s in $(SERVICES); do echo "==> $$s"; (cd services/$$s && npm run typecheck) || exit 1; done

test:
	@for p in $(PROVIDERS); do echo "==> $$p"; (cd providers/$$p && npm test) || exit 1; done
	@for s in $(SERVICES); do echo "==> $$s"; (cd services/$$s && npm test) || exit 1; done

build:
	@for p in $(PROVIDERS); do echo "==> $$p"; (cd providers/$$p && npm run build) || exit 1; done
	@for s in $(SERVICES); do echo "==> $$s"; (cd services/$$s && npm run build) || exit 1; done

e2e:
	@for p in $(PROVIDERS); do echo "==> $$p"; (cd providers/$$p && npm run test:e2e) || exit 1; done

docker-build:
	docker build -t karaoke-eternal-youtube-provider:local providers/youtube
	docker build -t karaoke-eternal-archive-provider:local providers/archive
	docker build -t karaoke-eternal-media-tracker:local services/media-tracker-service

stack-up:
	cd stack && docker compose up -d

stack-build:
	cd stack && docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build

stack-down:
	cd stack && docker compose down

stack-logs:
	cd stack && docker compose logs -f

release:
	@test -n "$(VERSION)" || (echo "usage: make release VERSION=v0.1.0" && exit 1)
	git tag -a "$(VERSION)" -m "$(VERSION)"
	git push origin "$(VERSION)"

clean:
	rm -rf providers/*/dist providers/*/node_modules services/*/dist services/*/node_modules services/*/admin-ui/dist
