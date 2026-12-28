// 화면에 보일 타일 목록. 기기를 추가·변경하려면 여기만 고치면 된다(앱 재설치 불필요).
//  ha       : Home Assistant entity_id. 집 Wi-Fi 에서 집 서버가 연결돼 있으면 이 경로를 먼저 쓴다(로컬, 자세한 정보).
//  google   : 구글 홈의 기기 이름(googleRoom 방에서 찾고, 없으면 이름이 하나뿐일 때 그것). 집 밖에서는 이 경로.
//  VACUUM 은 google 이름이 없으면 구글 홈의 로봇청소기(하나뿐일 때)를 쓴다.
//  haBattery: 배터리 % 센서
window.CONFIG = {
  rooms: ["거실", "주방", "안방", "윤수방", "컴퓨터방"],
  weather: "weather.jib",
  tiles: [
    { id: "geone", room: "거실", label: "거네", kind: "LIGHT", google: "거네" },
    { id: "geokeo", room: "거실", label: "거커", kind: "LIGHT", google: "거커" },
    { id: "tidong", room: "거실", label: "티동", kind: "LIGHT", google: "티동" },
    { id: "byeokdong", room: "거실", label: "벽동", kind: "LIGHT", google: "벽동" },
    { id: "tv", room: "거실", label: "TV", kind: "TV", google: "Samsung UA8070 65 TV",
      haRemote: "remote.samsung_ua8070_65_tv_ku65ua8070fxkr" },
    { id: "purifier", room: "거실", label: "공기청정기", kind: "PURIFIER", google: "공기청정기" },
    { id: "dehum_lg", room: "거실", label: "제습기", kind: "DEHUMIDIFIER", ha: "humidifier.jeseubgi" },
    { id: "ac_living", room: "거실", label: "에어컨", kind: "AC", ha: "climate.eeokeon", google: "에어컨" },
    { id: "vacuum", room: "거실", label: "로봇청소기", kind: "VACUUM", ha: "vacuum.roborock_qrevo_edgec",
      haBattery: "sensor.roborock_qrevo_edgec_battery" },

    // 주방: HA 의 151/152/153 이 주네/주동/주냉 중 어느 것인지 아직 모름 → 구글만
    { id: "junae", room: "주방", label: "주네", kind: "LIGHT", google: "주네" },
    { id: "judong", room: "주방", label: "주동", kind: "LIGHT", google: "주동" },
    { id: "junaeng", room: "주방", label: "주냉", kind: "LIGHT", google: "주냉" },

    { id: "light_anbang", room: "안방", label: "조명", kind: "LIGHT", ha: "light.anbang", google: "안방 1" },
    { id: "ac_anbang", room: "안방", label: "에어컨", kind: "AC", ha: "climate.anbang", google: "안방" },
    { id: "dehum_samsung", room: "안방", label: "제습기", kind: "DEHUMIDIFIER", google: "제습기" },

    { id: "light_yunsu", room: "윤수방", label: "조명", kind: "LIGHT", ha: "light.aibang", google: "아이방 1" },
    { id: "ac_yunsu", room: "윤수방", label: "에어컨", kind: "AC", ha: "climate.yunsubang", google: "윤수방" },

    { id: "light_computer", room: "컴퓨터방", label: "조명", kind: "LIGHT", ha: "light.keompyuteobang", google: "컴퓨터방 1" },
    { id: "ac_computer", room: "컴퓨터방", label: "에어컨", kind: "AC", ha: "climate.keompyuteobang", google: "컴퓨터방" },
  ],
};
