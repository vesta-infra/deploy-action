# Deploy to Vesta

A GitHub Action that deploys a container image to Kubernetes through [Vesta](https://getvesta.sh), and waits until the new version is running. GitHub needs no kubeconfig and no access to your cluster, only a Vesta token.

```yaml
- uses: vesta-infra/deploy-action@v1
  with:
    url: https://vesta.example.com
    token: ${{ secrets.VESTA_TOKEN }}
    app: my-app
    environment: staging
    tag: ${{ github.sha }}
```

If the new version does not start, the job fails and says why, for example `ImagePullBackOff`.

## Before you start

- **An app in Vesta** that deploys an existing image. Its image repository is set there; this action only chooses the tag.
- **An address the runner can reach.** GitHub's own runners need Vesta to be on the internet. For a private Vesta, use a [self-hosted runner](https://docs.github.com/en/actions/concepts/runners/self-hosted-runners).
- **A token.** In Vesta, open **Settings → General → API Keys**, create a key with only the **deploy** scope, and save it as a repository secret named `VESTA_TOKEN`. The key acts as the person who made it, so they need a role that can deploy to that environment.

## Build, push and deploy

```yaml
name: Deploy
on:
  push:
    branches: [main]

jobs:
  deploy:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      packages: write
    steps:
      - uses: actions/checkout@v7
      - uses: docker/login-action@v4
        with:
          registry: ghcr.io
          username: ${{ github.actor }}
          password: ${{ secrets.GITHUB_TOKEN }}
      - uses: docker/build-push-action@v7
        with:
          push: true
          tags: ghcr.io/acme/my-app:${{ github.sha }}
      - uses: vesta-infra/deploy-action@v1
        with:
          url: https://vesta.example.com
          token: ${{ secrets.VESTA_TOKEN }}
          app: my-app
          environment: staging
          tag: ${{ github.sha }}
```

Give every build its own tag, as the commit does here. Deploying a tag the app already runs changes nothing, so a moving tag such as `latest` does not bring in a new image.

If the image is private, Vesta needs a registry credential to pull it.

## Inputs

| Input | Required | Default | |
|---|---|---|---|
| `url` | Yes | | Address of your Vesta dashboard |
| `token` | Yes | | Vesta API key with the deploy scope |
| `app` | Yes | | Name of the app |
| `environment` | Yes | | Environment to deploy to |
| `tag` | Yes | | Image tag to run |
| `reason` | | Link to the workflow run | Note kept in Vesta's audit log |
| `commit-sha` | | The workflow's commit | Commit the image was built from, also kept there |
| `wait` | | `true` | Wait until the new version is running |
| `timeout` | | `10m` | How long to wait, such as `90s`, `10m` or `1h` |

## Outputs

| Output | |
|---|---|
| `deployment-id` | ID Vesta gave the deploy |
| `image` | Full image reference |
| `status` | See below |

| `status` | Meaning | Job |
|---|---|---|
| `running` | The new version is running | Passes |
| `accepted` | Vesta took the deploy, and the action did not wait | Passes |
| `stopped` | The app is stopped or asleep. The new tag is used when it starts | Passes with a warning |
| `failed` | The new version did not start, or the deploy was refused | Fails |
| `superseded` | Another deploy to the same environment replaced this one | Fails |
| `timeout` | Not running in time. Vesta keeps trying | Fails |

A failed deploy is not rolled back for you.

Waiting needs a Vesta version that can report on a deploy. On an older one the action still deploys, and warns that it could not wait.

## Something not working?

| Message | What to check |
|---|---|
| `Missing input: token` | The secret is not set, or the run cannot read it. Pull requests from forks cannot |
| `The token was not accepted` | The key expired or was deleted. Keys last 90 days unless you choose otherwise |
| `This token may not deploy` | The key needs the **deploy** scope, and its owner a role that can deploy there |
| `environment "…" not found` | Spell the environment as Vesta does, and add it to the app |
| `Could not reach Vesta` | The runner must be able to open the address |
| `ImagePullBackOff` | The tag was not pushed, or Vesta has no credential for a private image |

## Security

The token is masked in the log and only sent to the address you give. The action does not follow redirects, and has no dependencies: what you see in [`src`](src) is what runs.

## Licence

[GPL-3.0](LICENSE)
