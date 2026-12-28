# Solar frontend replacement

An ephemeral app for personal use that replaces for the horrible [dessmonitor.com](https://www.dessmonitor.com/)/[smartESS](https://apps.apple.com/us/app/smartess/id1334656760) clients for Alibaba solar hybrid inverters (like the PowMr series). 

This is single-user throwaway web app that an LLM reverse-engineered for a personal use/hosting - logins are set in an environment variable. Dessmonitor kindly still handles all the CAN/timeseries storage/hosting, this just replaces the client app. But this makes it good enough IMO.


## Getting Started

Copy .env.example to .env, fill in your credentials (SOLAR_USERNAME, SOLAR_PASSWORD), run:

```sh
uv run solar_monitor.py
```

and go to `localhost:8080`.


## Remote hosting

Alternatively, host the docker container on your server, desktop or Pi and access 8080 through Tailscale. Or hook it up to a domain of your choosing. 

## Thanks and references

- [HA Dessmonitor](https://github.com/andreas-glaser/ha-dessmonitor)
- [Home Assistant Dessmonitor](https://github.com/Antoxa1081/home-assistant-dess-monitor)


![](/demo.jpg)
