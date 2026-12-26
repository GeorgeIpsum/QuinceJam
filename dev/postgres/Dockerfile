# The tag says which release this is and the digest is what gets pulled. Dependabot
# moves the two together.
FROM postgres:18.7@sha256:5bf055c7e002b432aea71501b03b09c53097f68e4456a87529efb48637fae579
RUN apt-get update \
 && apt-get install -y --no-install-recommends postgresql-18-partman postgresql-18-pgvector \
 && rm -rf /var/lib/apt/lists/*
