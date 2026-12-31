# Encrypting the server's disk over SSH

For whoever runs the server (the manager, Debian 13). At the end the whole system disk is encrypted, and after every
restart someone types a passphrase over SSH before Apollo SFS and Budj.It come back.

[deploy/encrypt-disk.sh](deploy/encrypt-disk.sh) does the work. It was rehearsed twice from start to finish on a virtual
Debian 13 server; [what was tested](#what-the-rehearsal-covered) is below. Nothing here has run on the real server.

**Offline time:** the backup, plus four restarts of a few minutes each. The long part, encrypting, runs while the
server is in use.

## Before you start

- [ ] You reach the server on its own network (`ssh apollo@192.168.…`), not through a VPN or tunnel that runs on the
      server itself. Early in the start only the local address answers, on port **2222**.
- [ ] You log in with an SSH key. If not, run `ssh-copy-id apollo@SERVER` on your computer.
- [ ] You can get a screen and keyboard to the server if you have to. The steps do not need them; a mishap might.
- [ ] You have a passphrase of several random words, at least 20 characters, in your password manager **and** on paper.
      **Without it everything on the disk is lost. Nobody can recover it.**
- [ ] You have your backup key pair (`age-keygen -o budjit-backup-key.txt`, on your own computer).
- [ ] The power is reliable for the next hour, and nobody deploys meanwhile.

Get this version of the repository onto the server and look whether everything fits:

```bash
cd /home/apollo/Budj.It/deploy
sudo ./encrypt-disk.sh check
```

It changes nothing. Solve every line marked `NO` first. If something about the disk is `NO`, stop: these steps are not
for that layout.

## 1. Back up

`DIR` is a folder on **another** disk, with more free space than `/` uses. On the 8 TB drive, use a new folder beside
MinIO's `data` folder, not inside it. `KEY` is the public key, `age1…`.

```bash
sudo ./encrypt-disk.sh backup DIR KEY
```

Apollo SFS and Budj.It are offline until it is done. Then copy the three files to your own computer, and check there that
your private key opens the copy:

```bash
sha256sum -c system-….sha256
age -d -i budjit-backup-key.txt system-….tar.zst.age | zstd -d | tar -tf - | tail -3    # must list files, no errors
```

**Do not go on until this works.** The backup holds the system disk only, not the files on the storage drives.

## 2. Make room

```bash
sudo ./encrypt-disk.sh prepare      # note the fingerprint it shows
sudo reboot
```

Within 10 minutes, from your computer:

```bash
ssh -p 2222 root@SERVER             # compare the fingerprint
shrink-disk
```

The server then starts by itself. Log in as usual and run:

```bash
cd /home/apollo/Budj.It/deploy
sudo ./encrypt-disk.sh boot         # moves /boot to its own partition
sudo reboot
```

**Cannot connect on port 2222?** Wait. After 10 minutes the server starts as usual, and nothing has changed. Do not go on
until this connection works, because you will need it at every start.

## 3. Encrypt

Log in as usual:

```bash
cd /home/apollo/Budj.It/deploy
sudo ./encrypt-disk.sh encrypt
sudo reboot
```

Within 10 minutes, from your computer:

```bash
ssh -p 2222 root@SERVER
encrypt-disk                        # choose the passphrase, then give it once more to unlock
```

**There is no way back after this except the backup.** Log in as usual again:

```bash
cd /home/apollo/Budj.It/deploy
sudo ./encrypt-disk.sh run          # asks for the passphrase, then works in the background
sudo ./encrypt-disk.sh status       # how far it is
```

You can log out, and the sites work meanwhile. If the server restarts or loses power, unlock it as in step 5 and give
`run` again: it goes on from there.

## 4. Finish

When `status` says `/ is encrypted. Next: finish`:

```bash
sudo ./encrypt-disk.sh finish       # encrypts swap and saves the key header
sudo reboot
```

Unlock it as in step 5. Then copy `/root/disk-header-….img` to your own computer and delete it on the server. With the
passphrase, it can rescue the disk if the first part of it is damaged.

Last, `sudo ./deploy.sh subapp budjit status` in the apollo-sfs repository must say `encrypted` for the database disk.
The backup disk says so too when `/var/backups` is on the same disk.

## 5. After every restart from now on

```bash
ssh -p 2222 root@SERVER             # asks for the passphrase and closes
```

Until then **both sites are down**, also after a power cut. If it says `Try again later`, the server was not ready yet:
connect again. When your SSH key or the server's address changes, change them in `/etc/dropbear/initramfs/authorized_keys`
and `/etc/initramfs-tools/conf.d/unlock-over-ssh`, and run `sudo update-initramfs -u -k all`.

## If something goes wrong

| What you see | What to do |
|---|---|
| `STOPPED: …` | Read the reason. Nothing after it was done. Once it is solved, give the same command again |
| The connection breaks during `shrink-disk` or `encrypt-disk` | The work goes on. Connect again: the same command shows how it ends |
| You want to stop before step 3's `encrypt-disk` | `skip-step` in the early login, or `sudo ./encrypt-disk.sh cancel` |
| `systemd-cryptsetup@root_crypt` failed, after a skipped `encrypt-disk` | Expected: there was nothing to unlock |
| `maximum number of tries exceeded` | Three wrong passphrases. Connect again |
| The server does not come back at all | Screen and keyboard: the start menu and any message are there. Otherwise restore |

### Restoring the backup

Start the server from a Debian live USB stick, with the backup and your private key at hand. As root, and with the
**right** disk name:

```bash
apt-get update && apt-get install -y age zstd fdisk dosfstools
DISK=/dev/nvme0n1; B=system-….tar.zst.age; L=system-….layout.txt      # $L lists the partitions and their UUIDs
sed -n '/^label:/,/^# blkid/p' $L | grep -v '^#\|^device:\|last-lba' | sfdisk $DISK      # ERASES $DISK
mkfs.vfat -i XXXXXXXX ${DISK}p1            # the UUID of p1 without the dash
mkfs.ext4 -U UUID-OF-P2 ${DISK}p2
mkswap -U UUID-OF-P3 ${DISK}p3             # if there is a swap partition
mount ${DISK}p2 /mnt; mkdir -p /mnt/boot/efi; mount ${DISK}p1 /mnt/boot/efi
age -d -i budjit-backup-key.txt $B | zstd -d | tar --acls --xattrs --xattrs-include='*' --numeric-owner -C /mnt -xpf -
for d in dev proc sys; do mount --rbind --make-rslave /$d /mnt/$d; done
chroot /mnt grub-install --force-extra-removable && chroot /mnt update-grub
sync; reboot
```

`tar` complains about ACLs in `/boot/efi`; that is harmless. The restored disk is **not** encrypted.

## What the rehearsal covered

| Tested on the virtual server | Result |
|---|---|
| All steps, twice, the second time with Docker Swarm and a Postgres service | Worked; checksums of 3 GB of files and the database matched |
| Nobody connects within 10 minutes | Started as usual, nothing changed |
| SSH connection lost while the partition was made smaller | Finished by itself |
| Power cut during the encryption, while files were being written, at 15%, 20% and 30% | Unlocked, no file damaged, went on |
| Wrong passphrases; steps given too early or twice | Refused, or asked again |
| Restoring the backup to an empty disk (from a running Debian, not from a USB stick) | Started; files and database complete |
| Kernel reinstalled afterwards | Started |

**Not covered:** your server's own hardware, above all whether its network card works that early (step 2 shows that before
anything irreversible); Secure Boot; losing power while the partition is made smaller, which took seconds; a real power
cut, which can also lose what the drive had not written yet; and how long your disk takes.

## What it protects against

A stolen or discarded disk or server, once it is switched off. It does not protect a running, unlocked server from someone
who gets into it. The start-up files in `/boot` stay readable, but hold no bank data. They do hold the key that identifies
the server on port 2222.
