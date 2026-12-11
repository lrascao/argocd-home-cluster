# daikin-controller

The controller's source, image and runbook (authorizing against Daikin,
health, rate limit) live in `ansible-local-network/services/daikin-controller`.
The image tag in `charts/local/templates/deployment.yaml` must match that
directory's `VERSION`.

The client secret is in the `daikin-credentials` SealedSecret, never in this
repo.
