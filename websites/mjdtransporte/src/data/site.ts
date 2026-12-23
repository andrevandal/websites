// Single source for the site's facts and copy (copy v2, adjusted).
// `null` means "not supplied yet": the UI omits the field instead of faking it.

// Keeps "São Paulo" on one line in headlines.
const nb = (s: string) => s.replaceAll("São Paulo", "São\u00A0Paulo")

export const company = {
  name: "MJD Cometa Transporte",
  legalName: "MJD Cometa Transporte LTDA",
  cnpj: "49.877.146/0001-09",
  rntrc: null as string | null,
  foundedYear: 2023,
  clients: 30,
  url: "https://mjdtransporte.log.br",
  whatsapp: "551123030021",
  phoneDisplay: "(11) 2303-0021",
  phoneTel: "+551123030021",
  // From the IDV business card; replace when the real domain mailbox exists.
  email: "contato@mjdtransporte.log.br",
  instagram: "https://www.instagram.com/mjdcometa.transporte",
  hours: "Segunda a sexta, das 8h às 17h45",
  hoursShort: "Seg. a sex., 8h às 17h45",
  headquarters: {
    title: "Matriz em Guarulhos (SP)",
    street: "Av. Patos, 148",
    zip: "07222-010",
  },
  branch: {
    title: "Filial em Petrolina (PE)",
    street: "R. José Bruno de Brito, 115",
    district: "Cohab\u00A0Massangano",
    // Not supplied yet.
    zip: null as string | null,
  },
}

export const nav = [
  { href: "#empresa", label: "A empresa" },
  { href: "#cargas", label: "Cargas" },
  { href: "#frota", label: "Frota" },
  { href: "#seguranca", label: "Segurança" },
  { href: "#regioes", label: "Regiões" },
  { href: "#duvidas", label: "Dúvidas" },
]

export const meta = {
  title: "Transportadora de São Paulo para o Nordeste | MJD Cometa",
  description:
    "Transportadora com matriz em Guarulhos (SP) e cargas para Bahia, Pernambuco e Ceará. Orçamento no mesmo dia, carga segurada e viagem rastreada.",
}

export const quoteMessage =
  "Olá, MJD Cometa! Vim pelo site e gostaria de fazer uma cotação de frete."

export const hero = {
  // Bucket key of the 2880x968 hero photo (`images/hero.jpg`); no photo while null.
  photo: null as string | null,
  // Odd entries are highlighted.
  title: [
    "Entre ",
    nb("São Paulo"),
    " e o ",
    "Nordeste",
    ", a gente sabe o caminho",
  ],
  text: "Somos uma transportadora especializada nessa rota, a serviço de indústrias que dependem de cada entrega para seguir produzindo.",
  cta: "Solicitar cotação",
  secondary: "Como atendemos",
}

export const about = {
  label: "Nosso manifesto",
  title: "Por que fazemos essa estrada",
  // Bucket key of the 1600x1400 photo (`images/manifesto.jpg`); placeholder while null.
  photo: null as string | null,
  photoAlt: "Ponte estaiada de Guarulhos e, abaixo, vista aérea de Petrolina",
  // The first paragraph is the lead.
  paragraphs: [
    "São cerca de 2.100 km entre Guarulhos e Petrolina. Sabemos quais trechos costumam atrasar uma viagem e o que cada posto fiscal confere no caminho. É por ela que levamos as cargas de fábricas e usinas.",
    "Do outro lado de cada frete tem uma produção esperando. Uma peça que não chega pode parar uma máquina, e um insumo atrasado pode segurar o dia inteiro de uma fábrica.",
    "Por isso, cada carga sai da nossa base com a documentação conferida e o prazo combinado. Queremos que as empresas que atendemos possam contar com a gente para produzir mais e crescer.",
  ],
  facts: [
    { label: "Matriz", value: "São Paulo (Guarulhos)" },
    { label: "Filial", value: "Pernambuco (Petrolina)" },
    {
      label: "Prazo de viagem",
      value: "2 a 5 dias para BA e PE, 5 a 10 dias para CE",
    },
  ],
}

export const why = {
  title: "Quem cota a sua carga acompanha até a entrega",
  text: "Em muitas transportadoras, o pedido passa por vários setores até alguém responder. Aqui, você fala direto com quem conhece a operação.",
  cta: "Pedir orçamento pelo WhatsApp",
  chat: [
    {
      from: "client",
      text: "Bom dia. Preciso levar 12 paletes de peças de São Paulo para Petrolina na quinta.",
    },
    {
      from: "mjd",
      text: "Bom dia! Consigo, sim. Prefere que a gente colete aí ou vai trazer até a nossa matriz? Qual o peso aproximado?",
    },
    {
      from: "client",
      text: "Pode coletar, a partir das 7h. Uns 8 mil quilos.",
    },
    {
      from: "mjd",
      text: "Te mandei o orçamento. Aprovando hoje, eu reservo o caminhão para quinta. Só me manda a nota fiscal antes da coleta para eu conferir.",
    },
    {
      from: "mjd",
      text: "Saindo na quinta, a previsão de entrega em Petrolina é entre sábado e terça.",
    },
  ] as { from: "client" | "mjd"; text: string }[],
}

export const cargo = {
  title: nb("O que circula entre a indústria de São Paulo e o Nordeste"),
  items: [
    {
      name: "Produto acabado",
      photo: null as string | null, // images/cargas/produto-acabado.jpg
      text: "Da fábrica para o distribuidor ou o cliente final.",
    },
    {
      name: "Sacaria e ensacados",
      photo: null as string | null, // images/cargas/sacaria-ensacados.jpg
      text: "Produtos em sacos e big bags, paletizados ou a granel embalado.",
    },
    {
      name: "Insumos industriais",
      photo: null as string | null, // images/cargas/insumos-industriais.jpg
      text: "Matérias-primas e materiais de produção, coletados direto no fornecedor.",
    },
    {
      name: "Peças e componentes",
      photo: null as string | null, // images/cargas/pecas-componentes.jpg
      text: "Peças de reposição para máquinas industriais, agrícolas e de usinas.",
    },
    {
      name: "Máquinas e equipamentos",
      photo: null as string | null, // images/cargas/maquinas-equipamentos.jpg
      text: "Transportados em veículo compatível com o peso e as dimensões de cada peça.",
    },
    {
      name: "Químicos classificados",
      photo: null as string | null, // images/cargas/quimicos.jpg
      text: "Com a documentação de transporte exigida para cada produto.",
    },
    {
      name: "Encomendas e fracionadas",
      photo: null as string | null, // images/cargas/encomendas-fracionadas.jpg
      text: "Volumes que não ocupam um veículo inteiro e viajam junto com outras cargas.",
    },
  ],
  footer: {
    title: "A sua carga não está na lista?",
    text: "Mande a descrição pelo WhatsApp e dizemos se conseguimos levar.",
  },
}

export type FleetKind = "carreta" | "bau"
export const fleet = {
  title: "Veículo escolhido de acordo com a necessidade",
  // `capacity` and `pallets` stay null until the company confirms them.
  vehicles: [
    {
      id: "carreta" as FleetKind,
      name: "Carreta baú",
      model: "Scania P360 com carreta baú",
      text: "Faz a transferência das cargas entre São Paulo e o Nordeste. A carroceria fechada leva carga de grande volume protegida de chuva, poeira e violação.",
      capacity: null as string | null,
      pallets: null as string | null,
      ideal: "Transferência entre São Paulo e o Nordeste",
      photo: null as string | null, // images/frota/carreta.jpg, 4:3
    },
    {
      id: "bau" as FleetKind,
      name: "Caminhão baú",
      model: "Mercedes-Benz Accelo",
      text: "Faz coletas, entregas e viagens com cargas menores. Por ser menor, entra com mais facilidade em área urbana e em locais com acesso restrito a veículos grandes.",
      capacity: null as string | null,
      pallets: null as string | null,
      ideal: "Coletas, entregas e cargas menores",
      photo: null as string | null, // images/frota/bau.jpg, 4:3
    },
  ],
}

export const safety = {
  title: "Seguro, registro e documentação em dia, em todas as viagens",
  text: "A lei exige seguro e registro na ANTT de toda transportadora, e estamos em dia com os dois.",
  checklist: [
    {
      title: "Seguro com averbação automática",
      text: "Cada carga é registrada no seguro pelo sistema, sem depender de lançamento manual.",
    },
    {
      title: "Registro na ANTT (RNTRC) ativo",
      text: "Transportadora regular na Agência Nacional de Transportes Terrestres.",
    },
    {
      title: "Documentação conferida antes da saída",
      text: "Nota fiscal, CT-e e MDF-e revisados para a carga passar pelos postos fiscais entre os estados sem ficar retida.",
    },
    {
      title: "Veículos rastreados",
      text: "Você pode pedir a posição do caminhão pelo WhatsApp a qualquer momento da viagem, e recebe o comprovante de entrega no final.",
    },
  ],
}

export const regions = {
  title: nb("Conectar São Paulo ao Nordeste é a nossa especialidade"),
  items: [
    {
      state: "São Paulo",
      city: "Guarulhos" as string | null,
      name: "Nossa matriz",
      text: "Coletamos na sua empresa ou recebemos a carga na nossa matriz.",
      days: null as string | null,
    },
    {
      state: "Bahia",
      city: null as string | null,
      name: "Entrega direta",
      text: "A carga segue direto ao destinatário.",
      days: "2 a 5 dias",
    },
    {
      state: "Pernambuco",
      city: "Petrolina" as string | null,
      name: "Nossa filial",
      text: "Recebe e despacha as cargas de Pernambuco.",
      days: "2 a 5 dias",
    },
    {
      state: "Ceará",
      city: null as string | null,
      name: "Direta ou com parceiro local",
      text: "A carga vai direto ao destinatário ou segue com uma transportadora parceira na região.",
      days: "5 a 10 dias",
    },
  ],
  footer: {
    text: "Precisa de outra cidade do Nordeste?",
    strong: "Consulte a gente.",
  },
}

export const faq = {
  title: "Perguntas frequentes",
  items: [
    {
      q: "Quais estados vocês atendem?",
      a: "Levamos cargas entre São Paulo e a Bahia, Pernambuco e Ceará. Se o seu destino for outra cidade do Nordeste, consulte a gente e avaliamos.",
    },
    {
      q: "Quanto tempo a carga leva para chegar?",
      a: "De 2 a 5 dias até a Bahia e Pernambuco, e de 5 a 10 dias até o Ceará. O orçamento já traz a data de saída e a previsão de entrega.",
    },
    {
      q: "Como peço uma cotação?",
      a: "Pelo WhatsApp, telefone ou e-mail. Informe origem, destino, tipo de carga, peso e volume. O orçamento volta no mesmo dia.",
    },
    {
      q: "A carga viaja com seguro?",
      a: "Sim. Cada carga é averbada no seguro automaticamente, sem depender de lançamento manual.",
    },
    {
      q: "Posso acompanhar a viagem?",
      a: "Os veículos são rastreados. Peça a posição do caminhão pelo WhatsApp a qualquer momento e receba o comprovante de entrega no final.",
    },
    {
      q: "Qual o horário de atendimento?",
      a: "Segunda a sexta, das 8h às 17h45. As mensagens enviadas no fim de semana são respondidas na segunda.",
    },
    {
      q: "Vocês levam carga fracionada?",
      a: "Sim. Volumes que não ocupam um veículo inteiro viajam junto com outras cargas, com o mesmo cuidado.",
    },
  ],
}

export const footer = {
  tagline:
    "Transporte rodoviário de cargas entre São Paulo e a Bahia, Pernambuco e Ceará.",
}
