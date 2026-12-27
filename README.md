# Solar frontend replacement

An ephemeral app for personal use that replaces for the horrible [dessmonitor.com](https://www.dessmonitor.com/)/[smartESS](https://apps.apple.com/us/app/smartess/id1334656760) clients for PowMr solar hybrid inverters. This is an ephemeral LLM generated/reverse-engineered client for personal use - logins are hard-coded. Fill your credentials into the env, host the docker container on a server, Pi or your desktop and roll.

## Getting Started

Copy .env.example to .env, fill in your credentials (SOLAR_USERNAME, SOLAR_PASSWORD), run:

```sh
uv run solar_monitor.py
```

and go to `localhost:8080`.


## Remote hosting
Alternatively, host the container on your server, desktop or Pi and access 8080 through Tailscale. Or hook it up to a domain of your choosing. 


![](/demo.jpg)
