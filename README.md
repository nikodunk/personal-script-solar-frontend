# Solar frontend replacement

An is a static single-file replacement for the [dessmonitor.com](https://www.dessmonitor.com/)/[smartESS](https://apps.apple.com/us/app/smartess/id1334656760) web monitor apps for Alibaba solar inverters with an Eybond-collector (like the PowMr series), since their server doesn't enforce CORS.

This was LLM reverse-engineered from Dessmonitor's api. Dessmonitor/Eybond kindly still handles all the CAN/timeseries storage/api, this just talks to it over REST, replaces the client app and improves it for everyday use.


## Usage

Open index.html in your browser and login. Your session will be saved to localstorage.

Or host the index.html on your server, desktop or Pi.

## Thanks and references

- [HA Dessmonitor](https://github.com/andreas-glaser/ha-dessmonitor)
- [Home Assistant Dessmonitor](https://github.com/Antoxa1081/home-assistant-dess-monitor)


![](/demo.jpg)
