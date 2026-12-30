FROM node:24-slim
WORKDIR /app
COPY index.mjs .
# 0.0.0.0 is inside the container only; "docker run -p" decides who can reach it.
ENV SOLAR_HOST=0.0.0.0
USER nobody
EXPOSE 8080
# Lets "docker stop" end the app at once, as Ctrl+C does.
STOPSIGNAL SIGINT
CMD ["node", "index.mjs"]
