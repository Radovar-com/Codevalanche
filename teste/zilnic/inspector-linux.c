// Se încarcă din afară (LD_PRELOAD) peste aplicația construită, neschimbată, numai cât ține proba:
//  - deschide inspectorul WebKit al ferestrei, prin care proba citește ecranul;
//  - trimite serviciul de conturi către serverul fals de pe 127.0.0.1 (PROBA_CONT_GAZDA, PROBA_CONT_PORT).
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <dlfcn.h>
#include <netdb.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>

// O adresă rezervată măsurătorilor, pe care aplicația o acceptă pentru serviciul de conturi și care nu iese în internet.
#define ADRESA_CONT "198.18.0.9"

void *webkit_web_view_get_settings(void *vedere) {
  static void *(*adevarat)(void *);
  static void (*porneste)(void *, int);
  if (!adevarat) {
    adevarat = dlsym(RTLD_NEXT, "webkit_web_view_get_settings");
    porneste = dlsym(RTLD_DEFAULT, "webkit_settings_set_enable_developer_extras");
  }
  void *setari = adevarat(vedere);
  if (setari && porneste) porneste(setari, 1);
  return setari;
}

int getaddrinfo(const char *nume, const char *serviciu, const struct addrinfo *cerere, struct addrinfo **raspuns) {
  static int (*adevarat)(const char *, const char *, const struct addrinfo *, struct addrinfo **);
  if (!adevarat) adevarat = dlsym(RTLD_NEXT, "getaddrinfo");
  const char *gazda = getenv("PROBA_CONT_GAZDA");
  return adevarat(gazda && nume && strcmp(gazda, nume) == 0 ? ADRESA_CONT : nume, serviciu, cerere, raspuns);
}

int connect(int fir, const struct sockaddr *adresa, socklen_t lungime) {
  static int (*adevarat)(int, const struct sockaddr *, socklen_t);
  if (!adevarat) adevarat = dlsym(RTLD_NEXT, "connect");
  const char *port = getenv("PROBA_CONT_PORT");
  if (port && adresa && adresa->sa_family == AF_INET && ((const struct sockaddr_in *)adresa)->sin_addr.s_addr == inet_addr(ADRESA_CONT)) {
    struct sockaddr_in local = *(const struct sockaddr_in *)adresa;
    local.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    local.sin_port = htons((unsigned short)atoi(port));
    return adevarat(fir, (const struct sockaddr *)&local, sizeof local);
  }
  return adevarat(fir, adresa, lungime);
}
