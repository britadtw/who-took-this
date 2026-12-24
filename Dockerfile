FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production PHOTO_LAN_DISCOVERY=0 PORT=3237 PHOTO_DB=/app/data/rooms.sqlite TZ=Asia/Taipei
COPY package.json game.mjs admin.mjs limits.mjs server.mjs ./
COPY public ./public
RUN mkdir data && chown node:node data
USER node
EXPOSE 3237
HEALTHCHECK --interval=15s --timeout=5s --start-period=5s --retries=3 CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node","server.mjs"]
