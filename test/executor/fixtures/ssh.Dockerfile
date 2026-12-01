FROM docker:28-cli
RUN apk add --no-cache openssh-server \
 && mkdir -p /root/.ssh \
 && chmod 700 /root/.ssh \
 && passwd -d root \
 && ssh-keygen -A
CMD ["sh", "-ec", "install -m 600 /run/atex_key.pub /etc/ssh/atex_authorized_keys; exec /usr/sbin/sshd -D -e -o PermitRootLogin=prohibit-password -o PasswordAuthentication=no -o AuthorizedKeysFile=/etc/ssh/atex_authorized_keys"]
