# Hugging Face Space (Docker SDK) running the Kokoro voice server on CPU.
FROM node:22-bookworm-slim
RUN useradd -m -u 1000 user
USER user
ENV HOME=/home/user PORT=7860 HF_HOME=/home/user/.cache
WORKDIR /home/user/app
COPY --chown=user package.json ./
RUN npm install --omit=dev --no-audit --no-fund --onnxruntime-node-install-cuda=skip
COPY --chown=user server.mjs ./
# Download the model at build time so a sleeping Space wakes faster.
RUN node -e "import('kokoro-js').then(({KokoroTTS})=>KokoroTTS.from_pretrained('onnx-community/Kokoro-82M-v1.0-ONNX',{dtype:'q8',device:'cpu'})).then(()=>console.log('model cached'))"
EXPOSE 7860
CMD ["node", "server.mjs"]
