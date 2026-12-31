# The tag says which release this is and the digest is what gets pulled. Dependabot
# moves the two together.
FROM postgres:19.0@sha256:a3b48114862b375a73475637947e96ac529f8833eb805f85e9b3c7257e5f03e8
RUN apt-get update \
 && apt-get install -y --no-install-recommends postgresql-18-partman postgresql-18-pgvector \
 && rm -rf /var/lib/apt/lists/*
