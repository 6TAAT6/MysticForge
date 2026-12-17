FROM docker.m.daocloud.io/library/python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    HOME=/app \
    TZ=Asia/Shanghai

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates ffmpeg \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

COPY main.py diagnostics.py diagnostic_http.py upstream_retry.py media_security.py remote_media.py live_stats.py VERSION ./
COPY tools/query_diagnostics.py ./tools/query_diagnostics.py
COPY static ./static
COPY workflows ./workflows

RUN mkdir -p API assets data output

EXPOSE 3000

CMD ["python", "main.py"]
