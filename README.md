# Solar frontend replacement

An ephemeral app for personal use that replaces for the [dessmonitor.com](https://www.dessmonitor.com/)/[smartESS](https://apps.apple.com/us/app/smartess/id1334656760) web monitor apps for Alibaba solar inverters with an Eybond-collector (like the PowMr series).

This is single-user web app for personal use that an LLM reverse-engineered from Dessmonitor's api. Logins are set in an environment variable. Dessmonitor/Eybond kindly still handles all the CAN/timeseries storage/api, this just talks to it over REST, replaces the client app and improves it for everyday use.


## Getting Started

Copy .env.example to .env, fill in your credentials (SOLAR_USERNAME, SOLAR_PASSWORD), run:

```sh
node index.mjs
```

and go to `localhost:8080`.


## Remote hosting

Alternatively, host the docker container on your server, desktop or Pi and access 8080 through Tailscale. Or hook it up to a domain of your choosing.

For Netlify, connect the repo (no build step or dependencies), set `SOLAR_USERNAME` and `SOLAR_PASSWORD` in Site configuration → Environment variables, and deploy. The function in `netlify/functions/app.mjs` handles all routes. Protect the site so its automatic login endpoint is not public.

## Thanks and references

- [HA Dessmonitor](https://github.com/andreas-glaser/ha-dessmonitor)
- [Home Assistant Dessmonitor](https://github.com/Antoxa1081/home-assistant-dess-monitor)


![](/demo.jpg)
